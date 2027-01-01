import {
  type FairnessEventStore,
  type FairnessReservationRecord,
  type FairnessReservationTerminalEvent,
  IndexedDbFairnessStore,
} from '../fairnessStore';
import type { DiagnosticSink } from './contracts';
import {
  DEFAULT_RECENT_ERROR,
  FairnessCancelledError,
  FairnessStateBusyError,
  getErrorMessage,
  isCancellationError,
} from './errors';
import { FairnessJournal, loadHistorySnapshot } from './journal';
import type { FairnessEvent, FairnessProjectedDraw } from './model';
import {
  acquireFairnessDrawLock,
  type FairnessDrawOwnership,
  supportsFairnessDrawLock,
  waitForFairnessDrawLock,
} from './ownership';
import { ProfileDirectory } from './profiles';
import { recoverInterruptedDraws } from './recovery';
import { ReservationCatalog, type ReservationSnapshot, reviewReservations } from './reservations';
import { FairnessNotifications, SerialOperations } from './synchronization';

type SessionHooks = {
  invalidate: (scope: 'profile' | 'history' | 'reservations') => void;
  unavailable: () => void;
  mayPrecompute: () => boolean;
  diagnostic: DiagnosticSink;
};

/**
 * Owns one active profile, its durable journal and the origin lock. Reads
 * may overlap, but version fences reject stale snapshots. Each write queues
 * locally before it can acquire a lock or access a claimed draw. No simulation
 * runs under the lock.
 */
export class DurableFairnessSession {
  readonly store: FairnessEventStore;
  readonly diagnostic: DiagnosticSink;
  readonly history = new FairnessJournal();
  readonly notifications: FairnessNotifications;
  readonly directory: ProfileDirectory;
  readonly reservations: ReservationCatalog;

  private readonly ownsStore: boolean;
  private readonly queue = new SerialOperations();
  private readonly reads = new Set<Promise<boolean>>();
  private readonly waitingTerminals = new Set<Promise<unknown>>();
  private readonly stopWaiting = new AbortController();
  private shutdown: Promise<void> | null = null;
  private changePending = false;
  private recoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private blocked = false;
  private lock: FairnessDrawOwnership | null = null;
  private loadingPromise: Promise<void> | null = null;
  private initialized = false;
  private failure: string | null = null;

  constructor(
    store: FairnessEventStore | undefined,
    readonly now: () => number,
    readonly createId: (prefix: string) => string,
    private readonly hooks: SessionHooks
  ) {
    this.diagnostic = hooks.diagnostic;
    this.store = store ?? new IndexedDbFairnessStore();
    this.ownsStore = !store;
    this.directory = new ProfileDirectory(this.store, this.now, this.createId);
    this.reservations = new ReservationCatalog(this.store, () => this.notifications.publish(), hooks.diagnostic);
    this.notifications = new FairnessNotifications(
      () => this.refreshAfterNotification(),
      (error) => {
        if (!isCancellationError(error)) this.markUnavailable(error);
      },
      () => `${this.now()}:${this.createId('state')}`
    );
  }

  get closing(): boolean {
    return this.shutdown !== null;
  }
  get loaded(): boolean {
    return this.initialized;
  }
  get available(): boolean {
    return this.initialized && this.failure === null;
  }
  get error(): string | null {
    return this.failure;
  }
  get foreignActiveDraw(): boolean {
    return this.blocked;
  }
  get idle(): Promise<void> {
    return this.queue.idle;
  }

  async resume(): Promise<void> {
    await this.ensureLoaded();
    this.failure = null;
  }

  close(cancel: (drawId: string) => Promise<void>): Promise<void> {
    if (this.shutdown) return this.shutdown;
    if (this.recoveryRetryTimer !== null) clearTimeout(this.recoveryRetryTimer);
    this.recoveryRetryTimer = null;
    this.shutdown = this.finishDisposal(cancel);
    return this.shutdown;
  }

  private async finishDisposal(cancel: (drawId: string) => Promise<void>): Promise<void> {
    try {
      // Initialization reports its own failure. Still drain queued work.
      await this.loadingPromise?.catch(() => undefined);
      await this.queue.idle;
      await Promise.allSettled(this.reads);
      for (const drawId of this.reservations.claimed.keys()) {
        await cancel(drawId);
      }
    } catch (error) {
      // The next owner can recover a claim whose terminal transaction failed.
      this.markUnavailable(error);
    } finally {
      this.stopWaiting.abort();
      if (this.lock && this.reservations.ownsDraw) await this.release(this.lock, 'dispose');
      await Promise.allSettled(this.waitingTerminals);
      if (this.lock) await this.release(this.lock, 'dispose');
      this.reservations.claimed.clear();
      this.reservations.clear();
      await this.reservations.drain();
      await this.notifications.close();
      if (this.ownsStore) this.store.close?.();
    }
  }

  private async refreshAfterNotification(): Promise<void> {
    if (!this.loaded || this.shutdown) return;
    await this.queue.idle;
    if (this.shutdown) return;
    const previousForeignActiveDraw = this.foreignActiveDraw;
    const durableChanged = await this.refresh();
    if (this.shutdown) return;
    const profilesChanged = await this.directory.refresh();
    if (this.shutdown) return;
    const foreignActiveDrawChanged = previousForeignActiveDraw !== this.foreignActiveDraw;
    if (!durableChanged && !profilesChanged && !foreignActiveDrawChanged) return;

    // A peer hint cannot overwrite this document's input edits.
    const autoPrecompute = !this.foreignActiveDraw && this.hooks.mayPrecompute();
    this.notifications.notify({ external: true, foreignActiveDraw: this.foreignActiveDraw, autoPrecompute });
  }

  notify(): void {
    this.notifications.notify({ external: false, foreignActiveDraw: this.foreignActiveDraw, autoPrecompute: true });
  }

  changed(): void {
    if (this.lock) {
      this.changePending = true;
      return;
    }
    this.notify();
  }

  async acquire(
    purpose: string,
    details: Readonly<Record<string, unknown>> = {}
  ): Promise<FairnessDrawOwnership | null> {
    if (this.lock) return null;
    this.diagnostic('fairness.draw-lock.acquire.start', { purpose, ...details });
    const result = await acquireFairnessDrawLock();
    if (result.status === 'acquired') {
      this.lock = result.ownership;
      this.diagnostic('fairness.draw-lock.acquire.ready', { purpose, ...details });
      return result.ownership;
    }
    this.diagnostic(result.status === 'busy' ? 'fairness.draw-lock.busy' : 'fairness.draw-lock.unavailable', {
      purpose,
      ...details,
    });
    return null;
  }

  async release(
    ownership: FairnessDrawOwnership | undefined,
    purpose: string,
    details: Readonly<Record<string, unknown>> = {}
  ): Promise<void> {
    if (!ownership) return;
    ownership.release();
    await ownership.released;
    if (this.lock === ownership) this.lock = null;
    this.diagnostic('fairness.draw-lock.release', { purpose, ...details });
    this.flushChanges();
  }

  /**
   * Serialize every durable Fairness mutation with the same origin lock used
   * by an active draw. Callers that already own the lock use the direct store
   * helpers explicitly; this avoids treating an unrelated async callback in
   * the same document as a re-entrant operation.
   */
  async mutate<T>(purpose: string, operation: () => Promise<T>): Promise<T> {
    if (this.closing) throw new FairnessCancelledError();
    // Web Locks serializes tabs, but it does not serialize callers in one
    // document when ifAvailable is used. Queue the local acquisition as well
    // so rapid input/policy events do not turn into spurious busy failures.
    return this.queue.run(() => this.mutateNow(purpose, operation));
  }

  /** A claim owns its lock across a race. Enqueue its continuation without
   * attempting to acquire that non-reentrant lock a second time. */
  run<T>(operation: () => Promise<T>): Promise<T> {
    return this.queue.run(operation);
  }

  /** The active claim has its own lock. A result from an earlier, unclaimed
   * draw must not wait inside the local queue: the claim may need that queue
   * to finish. Return the pending promise in a box to free this queue slot. */
  async runTerminal<T>(drawId: string, operation: () => Promise<T>): Promise<T | undefined> {
    const outcome = await this.queue.run(async () => {
      await this.ensureLoaded();
      const prepared = this.history.prepared(drawId);
      if (!prepared || this.reservations.claimed.has(drawId)) return { value: await operation() };
      const ownership = await this.acquire('draw-finalize', { drawId });
      if (ownership) {
        try {
          return { value: await operation() };
        } finally {
          await this.release(ownership, 'finalize', { drawId });
        }
      }
      const deferred = this.waitForTerminal(drawId, prepared, operation);
      this.waitingTerminals.add(deferred);
      return { deferred };
    });
    if (!outcome.deferred) return outcome.value;
    try {
      return await outcome.deferred;
    } finally {
      this.waitingTerminals.delete(outcome.deferred);
    }
  }

  private async waitForTerminal<T>(
    drawId: string,
    prepared: FairnessProjectedDraw,
    operation: () => Promise<T>
  ): Promise<T | undefined> {
    const profile = this.directory.activeId;
    const signal = this.stopWaiting.signal;
    const ownership = await waitForFairnessDrawLock(this.lock, signal);
    if (!ownership) {
      if (signal.aborted) throw new FairnessCancelledError();
      throw new FairnessStateBusyError();
    }
    return this.queue.run(async () => {
      try {
        if (this.lock || profile !== this.directory.activeId || !this.history.canSettle(drawId, prepared)) return;
        this.lock = ownership;
        // The terminal transaction refreshes the durable journal again before
        // writing. An identical ID in a replaced profile is not the same draw.
        return await operation();
      } finally {
        await this.release(ownership, 'finalize', { drawId });
      }
    });
  }

  private async mutateNow<T>(purpose: string, operation: () => Promise<T>): Promise<T> {
    // Opening a profile can recover an interrupted draw. Complete it
    // before taking the non-reentrant origin lock for this write.
    await this.ensureLoaded();
    if (this.reservations.ownsDraw) throw new FairnessStateBusyError();
    const ownership = await this.acquire(purpose);
    if (!ownership) throw new FairnessStateBusyError();
    try {
      await this.refreshHistory();
      await this.recover(ownership);
      return await operation();
    } finally {
      await this.release(ownership, purpose);
    }
  }

  private flushChanges(): void {
    // A listener may immediately request another operation. The browser
    // releases the origin lock after the callback, not when release() is called.
    if (this.lock || !this.changePending) return;
    this.changePending = false;
    this.notify();
  }

  private scheduleInterruptedRecoveryRetry(): void {
    if (this.shutdown || !supportsFairnessDrawLock() || this.recoveryRetryTimer !== null) return;
    this.recoveryRetryTimer = setTimeout(() => {
      this.recoveryRetryTimer = null;
      if (!this.loaded || this.reservations.ownsDraw) return;
      void this.mutate('interrupted-recovery-retry', async () => undefined).catch((error) => {
        if (error instanceof FairnessStateBusyError) {
          this.scheduleInterruptedRecoveryRetry();
          return;
        }
        if (!isCancellationError(error)) this.markUnavailable(error);
      });
    }, 1000);
  }

  /**
   * A tab-local projection is only a cache. Refresh it from the durable event
   * log at serialization boundaries so a tab cannot write policy changes or
   * claim a prepared draw from an older history snapshot.
   */
  async refreshHistory(): Promise<boolean> {
    if (!this.loaded || this.reservations.ownsDraw) return false;
    const profileId = this.directory.activeId;
    const version = this.history.version;
    const snapshot = await this.history.changes(this.store, profileId);
    if (!snapshot || profileId !== this.directory.activeId || version !== this.history.version) return false;
    const reservations = await this.reservations.read(profileId);
    if (profileId !== this.directory.activeId || version !== this.history.version || this.reservations.ownsDraw)
      return false;
    this.history.install(snapshot);
    this.hooks.invalidate('history');
    this.reservations.clear();
    this.installReservations(reservations);
    this.failure = null;
    this.diagnostic('fairness.state-refresh', { eventCount: this.history.events.length });
    return true;
  }

  private installReservations(snapshot: ReservationSnapshot): boolean {
    const review = reviewReservations(snapshot, this.history);
    this.blocked = review.blocked;
    if (review.interrupted.length) this.scheduleInterruptedRecoveryRetry();
    return this.reservations.reconcile(review);
  }

  /** Ready and claimed states do not change the event-log revision. Fence
   * both versions so a late read cannot resurrect an invalidated reservation. */
  private async refreshDurableReservations(): Promise<boolean> {
    if (!this.loaded || this.reservations.ownsDraw || !this.store.loadReservations) return false;
    const profile = this.directory.activeId;
    const version = this.history.version;
    const revision = this.reservations.revision;
    const snapshot = await this.reservations.read(profile);
    if (
      profile !== this.directory.activeId ||
      version !== this.history.version ||
      revision !== this.reservations.revision ||
      this.reservations.ownsDraw
    )
      return false;
    const changed = this.installReservations(snapshot);
    if (changed) this.hooks.invalidate('reservations');
    return changed;
  }

  // Public reads may overlap the queue. Prevent closing IndexedDB between
  // the history, reservation and optional profile reads of one refresh.
  async refresh(includeDirectory = false): Promise<boolean> {
    if (this.closing) return false;
    const read = this.refreshSnapshot(includeDirectory);
    this.reads.add(read);
    try {
      return await read;
    } finally {
      this.reads.delete(read);
    }
  }

  private async refreshSnapshot(includeDirectory: boolean): Promise<boolean> {
    const changed = (await this.refreshHistory()) || (await this.refreshDurableReservations());
    if (includeDirectory && !this.closing) await this.directory.refresh();
    return changed;
  }

  /** UI and export see accepted writes, including profile switches, before
   * refreshing the journal and the separate profile metadata. */
  async readLatest(): Promise<void> {
    if (this.closing) return;
    await this.ensureLoaded();
    await this.queue.idle;
    await this.refresh(true);
  }

  get hasLocalDraw(): boolean {
    return this.reservations.ownsDraw || this.history.hasLocalPreparation;
  }

  assertProfileReplaceable(): void {
    if (this.hasLocalDraw) throw new FairnessStateBusyError();
  }

  selectProfile(profileId: string): Promise<void> {
    if (this.closing) return Promise.reject(new FairnessCancelledError());
    // A profile switch changes the target of every subsequent local write.
    // Queue it with writes and other switches, without taking a cross-tab draw lock.
    return this.queue.run(() => this.selectProfileNow(profileId));
  }

  private async selectProfileNow(profileId: string): Promise<void> {
    await this.ensureLoaded();
    await this.directory.refresh();
    if (profileId === this.directory.activeId) return;
    // An event-only draw can have been settled by a peer since the last read.
    if (this.history.hasLocalPreparation) await this.refreshHistory();
    this.assertProfileReplaceable();
    this.directory.select(profileId);
    this.hooks.invalidate('profile');
    this.reservations.clear();
    this.history.reset();
    this.reservations.claimed.clear();
    this.initialized = false;
    await this.ensureLoaded();
    this.notify();
  }

  async clear(): Promise<void> {
    await this.ensureLoaded();
    if (!this.available) throw new Error(this.error ?? DEFAULT_RECENT_ERROR);
    await this.mutate('fairness-clear', async () => {
      this.assertProfileReplaceable();
      try {
        await this.store.clear(this.directory.activeId);
      } catch (error) {
        this.markUnavailable(error);
        throw error;
      }
      this.history.reset(true);
      this.blocked = false;
      this.hooks.invalidate('history');
      this.reservations.clear();
      this.reservations.claimed.clear();
      this.changed();
    });
  }

  /** The caller owns the origin lock and has refreshed history inside it.
   * Use the same reservation read for recovery and write deduplication. */
  async recover(ownership: FairnessDrawOwnership): Promise<readonly FairnessReservationRecord[]> {
    const profile = this.directory.activeId;
    const snapshot = await this.reservations.read(profile);
    this.blocked = snapshot.quarantined;
    if (!snapshot.records.some((r) => r.state === 'claimed' || this.history.draw(r.drawId))) return snapshot.records;
    let review = reviewReservations(snapshot, this.history);
    if (review.interrupted.length) {
      try {
        const changed = await recoverInterruptedDraws(
          ownership,
          review.interrupted,
          this.history,
          this.store,
          profile,
          this.now,
          this.createId,
          this.diagnostic
        );
        if (changed) this.changed();
      } catch (error) {
        this.markUnavailable(error);
        throw error;
      }
      review = reviewReservations(await this.reservations.read(profile), this.history);
    }
    this.blocked = review.blocked;
    this.reservations.reconcile(review);
    return [...review.ready.values()];
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.closing) throw new FairnessCancelledError();
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = (async () => {
      try {
        await this.directory.initialize();
        const [snapshot, records] = await Promise.all([
          loadHistorySnapshot(this.store, this.directory.activeId),
          this.reservations.read(this.directory.activeId),
        ]);
        this.history.install(snapshot);
        const review = reviewReservations(records, this.history);
        this.blocked = review.blocked;
        this.reservations.reconcile(review);
        if (review.interrupted.length) await this.tryRecoverAtStartup(review.interrupted.length);
        // The selected profile and journal must be initialized together. A
        // failed first read must never enable writes against the fallback ID.
        this.initialized = true;
        this.failure = null;
      } catch (error) {
        this.markUnavailable(error);
        throw error;
      } finally {
        this.loadingPromise = null;
      }
    })();
    return this.loadingPromise;
  }

  private async tryRecoverAtStartup(reservationCount: number): Promise<void> {
    const ownership = await this.acquire('interrupted-recovery', { reservationCount });
    if (!ownership) {
      this.scheduleInterruptedRecoveryRetry();
      return;
    }
    try {
      // A peer may have finalized its claim since the initial snapshot.
      const newer = await this.history.changes(this.store, this.directory.activeId);
      if (newer) this.history.install(newer);
      await this.recover(ownership);
    } finally {
      await this.release(ownership, 'interrupted-recovery', { reservationCount });
    }
  }

  persisted(events: readonly FairnessEvent[], revision = 1): void {
    if (this.history.persisted(events, revision)) this.changed();
  }

  // A read-side failure can disable new draws while an existing draw is
  // waiting to finish. Always try that verified terminal transaction once.
  appendTerminal(event: FairnessReservationTerminalEvent): Promise<void> {
    return this.appendAll([event], this.history.ownsPreparation(event.drawId));
  }

  append(event: FairnessEvent): Promise<void> {
    return this.appendAll([event]);
  }

  async appendAll(events: readonly FairnessEvent[], settling = false): Promise<void> {
    if (events.length === 0) return;
    if (!this.available && !settling) throw new Error(this.error ?? DEFAULT_RECENT_ERROR);
    try {
      await this.history.append(this.store, this.directory.activeId, events);
      this.changed();
    } catch (error) {
      this.markUnavailable(error);
      throw error;
    }
  }

  markUnavailable(error: unknown): void {
    this.failure = getErrorMessage(error);
    this.hooks.unavailable();
  }
}
