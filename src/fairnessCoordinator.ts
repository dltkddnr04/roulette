import {
  createFairnessExport,
  createFairnessId,
  createFairnessState,
  FAIRNESS_SIMULATION_RULESET_VERSION,
  type FairnessDrawCancelledEvent,
  type FairnessDrawPreparedEvent,
  type FairnessEvent,
  type FairnessExport,
  type FairnessMode,
  type FairnessProfile,
  type FairnessState,
  type FairnessStateReadOptions,
  projectFairnessEvents,
  searchBudget,
  validateFairnessExport,
} from './fairness';
import {
  buildSearchContext,
  type FairnessSearchContext,
  getRequestedRoundSeed,
  snapshotRequest,
} from './fairness/context';
import type {
  FairnessConfirmationResult,
  FairnessCoordinatorOptions,
  FairnessDiagnostic,
  FairnessPrecomputedPlan,
  FairnessPrepareDrawOptions,
  FairnessPreparedDraw,
  FairnessStartRequest,
  FairnessStateChange,
} from './fairness/contracts';
import { buildDrawDraft, mapWinnerMarbles, type PreparedDrawDraft, verificationFailure } from './fairness/draw';
import { expectedWinners } from './fairness/eligibility';
import {
  DEFAULT_RECENT_ERROR,
  FairnessCancelledError,
  FairnessStaleStateError,
  FairnessStateBusyError,
  getErrorMessage,
  isCancellationError,
  isFairnessInputError,
} from './fairness/errors';
import { createBaseEvent } from './fairness/events';
import { FairnessJournal, loadHistorySnapshot } from './fairness/journal';
import { acquireFairnessDrawLock, type FairnessDrawOwnership, supportsFairnessDrawLock } from './fairness/ownership';
import { hasProfileName, isFairnessMode, normalizeProfileName, uniqueImportedProfileName } from './fairness/profiles';
import { recoverInterruptedDraws } from './fairness/recovery';
import {
  type DurableFairnessReservation,
  getReservationIdentity,
  ReservationCatalog,
  type ReservationSnapshot,
  reviewReservations,
} from './fairness/reservations';
import {
  type ParsedFairnessEntry,
  parseFairnessEntries,
  participantNameKey,
  RosterBindings,
  type SyncedEntry,
  sameStrings,
} from './fairness/roster';
import { SearchCache, type SearchCandidate } from './fairness/searchCache';
import { clone, profileOrder } from './fairness/storage/records';
import { FairnessNotifications, SerialOperations } from './fairness/synchronization';
import {
  DEFAULT_FAIRNESS_PROFILE_ID,
  DEFAULT_FAIRNESS_PROFILE_NAME,
  type FairnessEventStore,
  type FairnessReservationRecord,
  type FairnessReservationTerminalEvent,
  IndexedDbFairnessStore,
} from './fairnessStore';
import { getSimulationParticipantSetup, MAX_MARBLES } from './utils/participants';
import type { Seed } from './utils/random';
import { readLocalStorage, readSessionStorage, writeLocalStorage, writeSessionStorage } from './utils/storage';

// Stable API for Roulette, the UI and external simulation callers.
export type {
  FairnessConfirmationResult,
  FairnessCoordinatorOptions,
  FairnessDiagnostic,
  FairnessHeadlessRunner,
  FairnessHeadlessRunnerOptions,
  FairnessHeadlessSearchRequest,
  FairnessPrecomputedPlan,
  FairnessPrepareDrawOptions,
  FairnessPreparedDraw,
  FairnessStartRequest,
} from './fairness/contracts';
export { mapMarbleIdsToEntries, mapMarbleIdsToParticipants } from './fairness/draw';
export { FairnessCancelledError, FairnessStaleStateError, FairnessStateBusyError } from './fairness/errors';
export { parseFairnessEntryName } from './fairness/roster';

const FAIRNESS_ENABLED_STORAGE_KEY = 'mbr_fairness_enabled';
const FAIRNESS_MODE_STORAGE_KEY = 'mbr_fairness_mode';
// Profile data is shared through IndexedDB, but selection is document-local so
// changing profiles in one tab cannot retarget another tab's active draw.
const FAIRNESS_ACTIVE_PROFILE_STORAGE_KEY = 'mbr_fairness_active_profile';
const FAIRNESS_PRECOMPUTE_DEBOUNCE_MS = 150;

export { runHeadlessRace } from './fairness/executor';

export class FairnessCoordinator {
  private readonly store: FairnessEventStore;
  private readonly search: SearchCache;
  private readonly now: () => number;
  private readonly createId: (prefix: string) => string;
  private readonly onDiagnostic: ((diagnostic: FairnessDiagnostic) => void) | null;
  private readonly notifications: FairnessNotifications;
  private readonly ownsStore: boolean;
  private shutdown: Promise<void> | null = null;
  private durableChangeNotificationPending = false;
  private recoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private foreignActiveDraw = false;

  private readonly history = new FairnessJournal();
  private currentInputs: string[] = [];
  private participantInputsDirty = false;
  private readonly bindings = new RosterBindings();
  // Origin locks serialize tabs. Keep local lock acquisition ordered
  // separately from in-lock history writes to avoid re-entrant waits.
  private readonly durable = new SerialOperations();
  private readonly mutations = new SerialOperations();
  private durableMutationActive = false;
  private pendingExclusionRequests = new Map<string, boolean>();
  private pendingRenameRequests = new Map<string, string>();
  private loadingPromise: Promise<void> | null = null;
  private loaded = false;
  private available = false;
  private enabled: boolean;
  private mode: FairnessMode;
  private profiles: FairnessProfile[] = [];
  private activeProfileId: string;
  private error: string | null = null;
  private operationToken = 0;
  private readonly reservations: ReservationCatalog;
  private readonly reservationWrites = new Map<string, Promise<DurableFairnessReservation>>();

  constructor(options: FairnessCoordinatorOptions = {}) {
    this.store = options.store ?? new IndexedDbFairnessStore();
    this.search = new SearchCache(options, (phase, details) => this.recordDiagnostic(phase, details));
    this.now = options.now ?? (() => Date.now());
    this.createId = options.createId ?? createFairnessId;
    this.onDiagnostic = options.onDiagnostic ?? null;
    this.enabled = readLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY) === 'true';
    const savedMode = readLocalStorage(FAIRNESS_MODE_STORAGE_KEY);
    this.mode = isFairnessMode(savedMode) ? savedMode : 'simple';
    this.activeProfileId = readSessionStorage(FAIRNESS_ACTIVE_PROFILE_STORAGE_KEY) ?? DEFAULT_FAIRNESS_PROFILE_ID;

    this.ownsStore = options.store === undefined;
    this.reservations = new ReservationCatalog(
      this.store,
      () => this.notifications.publish(),
      (phase, details) => this.recordDiagnostic(phase, details)
    );
    this.notifications = new FairnessNotifications(
      () => this.refreshAfterNotification(),
      (error) => {
        if (!isCancellationError(error)) this.markUnavailable(error);
      },
      () => `${this.now()}:${this.createId('state')}`
    );
  }

  /** Stop speculative work immediately. Drain accepted writes before closing
   * IndexedDB. A ready draw survives teardown for the next document. */
  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.operationToken++;
    this.search.dispose();
    if (this.recoveryRetryTimer !== null) clearTimeout(this.recoveryRetryTimer);
    this.recoveryRetryTimer = null;
    this.shutdown = this.finishDisposal();
    return this.shutdown;
  }

  private async finishDisposal(): Promise<void> {
    try {
      await this.loadingPromise;
      await this.durable.idle;
      await this.mutations.idle;
      for (const drawId of this.reservations.claimed.keys()) {
        await this.cancelDraw(drawId, 'Fairness coordinator was disposed');
      }
    } catch (error) {
      // The next owner can recover a claim whose terminal transaction failed.
      this.markUnavailable(error);
    } finally {
      for (const claim of this.reservations.claimed.values()) claim.ownership?.release();
      this.reservations.claimed.clear();
      this.reservations.clear();
      await this.notifications.close();
      if (this.ownsStore) this.store.close?.();
    }
  }

  private async refreshAfterNotification(): Promise<void> {
    if (!this.loaded || this.shutdown) return;
    const previousForeignActiveDraw = this.foreignActiveDraw;
    const durableChanged = await this.refreshDurableState();
    const profilesChanged = await this.refreshProfiles();
    const foreignActiveDrawChanged = previousForeignActiveDraw !== this.foreignActiveDraw;
    if (!durableChanged && !profilesChanged && !foreignActiveDrawChanged) return;

    // Only a tab whose local inputs still describe the refreshed durable
    // roster may speculate on the next Fairness plan. A divergent tab must
    // keep its newer local inputs untouched and wait for its next local
    // input-driven synchronization. A locally edited snapshot is an
    // explicit exception: its earlier sync may have lost a lock race, so
    // retry it once the foreign draw no longer owns the origin.
    const autoPrecompute =
      !this.foreignActiveDraw && (this.participantInputsDirty || this.currentInputsMatchKnownParticipants());
    this.notifications.notify({ external: true, foreignActiveDraw: this.foreignActiveDraw, autoPrecompute });
  }

  addStateChangeListener(listener: (change: FairnessStateChange) => void): () => void {
    return this.notifications.subscribe(listener);
  }

  private notifyStateChanged(): void {
    this.notifications.notify({ external: false, foreignActiveDraw: this.foreignActiveDraw, autoPrecompute: true });
  }

  private markDurableStateChanged(): void {
    if (this.durableMutationActive || this.reservations.ownsDraw) {
      this.durableChangeNotificationPending = true;
      return;
    }
    this.notifyStateChanged();
  }

  getFairnessEnabled(): boolean {
    return this.enabled;
  }

  getMode(): FairnessMode {
    return this.mode;
  }

  getActiveProfileId(): string {
    return this.activeProfileId;
  }

  /**
   * Emit opt-in timing data for profiling and integration tests. The default
   * production path has no observer and therefore pays no logging cost.
   */
  recordDiagnostic(phase: string, details?: Readonly<Record<string, unknown>>): void {
    if (!this.onDiagnostic) return;
    const clock =
      typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    try {
      this.onDiagnostic({ phase, at: clock, ...(details ? { details } : {}) });
    } catch {
      // A profiling callback must never interrupt a transaction or retain a lock.
    }
  }

  /** Start non-blocking worker/runtime warm-up after the app is ready. */
  initializeBackgroundResources(): void {
    if (this.shutdown || !this.enabled) return;
    this.search.executor.warmUp();
  }

  beginStart(): number {
    this.operationToken += 1;
    return this.operationToken;
  }

  isStartCurrent(token: number): boolean {
    return !this.shutdown && token === this.operationToken;
  }

  invalidateStart(): void {
    this.operationToken += 1;
    this.invalidateSearchState();
  }

  /** Invalidate speculative work without cancelling an active start token. */
  invalidatePrecompute(): void {
    this.invalidateSearchState();
  }

  schedulePrecompute(
    request: FairnessStartRequest,
    delay = FAIRNESS_PRECOMPUTE_DEBOUNCE_MS
  ): Promise<FairnessPrecomputedPlan | null> {
    if (this.shutdown || !this.enabled) return Promise.resolve(null);
    const snapshot = snapshotRequest(request);
    return this.search.schedule(delay, () => this.precompute(snapshot));
  }

  async precompute(request: FairnessStartRequest): Promise<FairnessPrecomputedPlan | null> {
    request = snapshotRequest(request);
    let generation = this.search.generation;
    this.search.assertCurrent(generation);
    this.recordDiagnostic('precompute.start', { generation });
    await this.ensureLoaded();
    await this.durable.idle;
    await this.mutations.idle;
    await this.refreshDurableState();
    if (this.foreignActiveDraw) {
      this.recordDiagnostic('precompute.blocked-active-draw', { generation: this.search.generation });
      return null;
    }
    generation = this.search.generation;
    this.search.assertCurrent(generation);
    const context = await this.createSearchContext(request, undefined, generation);
    // A context may finish building after another policy mutation invalidated
    // its generation. Never hand that stale context back to the UI, including
    // the strict-balance path where no headless search is awaited.
    this.search.assertCurrent(generation);
    this.recordDiagnostic('precompute.context-ready', {
      generation,
      key: context.key,
      mustSearch: context.mustSearch,
      budget: context.budget,
    });
    const requestedSeed = getRequestedRoundSeed(request);
    const existingReservation = this.findDurableReservation(
      context,
      requestedSeed,
      request.allowPersistedReservationSeed === true
    );
    if (existingReservation) {
      const plan = this.createPrecomputedPlan(context, requestedSeed, existingReservation);
      this.recordDiagnostic('precompute.reservation-hit', {
        generation,
        key: context.key,
        seed: plan.seed,
        reservationId: plan.reservationId,
      });
      return plan;
    }
    const candidate = await this.prepareCandidate(context, requestedSeed);
    this.search.assertCurrent(generation);
    const reservation = await this.ensureDurableReservation(context, candidate);
    const plan = this.createPrecomputedPlan(context, candidate.seed, reservation);
    this.recordDiagnostic('precompute.ready', {
      generation,
      key: context.key,
      seed: plan.seed,
      reservationId: plan.reservationId,
    });
    return plan;
  }

  /**
   * Look up a fully cached reservation synchronously, then persist its compact
   * ready-to-claimed transition before materializing the draw. The caller
   * still falls back to prepareDraw when the cache is not complete.
   */
  tryPrepareDrawFromCache(
    request: FairnessStartRequest,
    token: number,
    options: FairnessPrepareDrawOptions = {}
  ): Promise<FairnessPreparedDraw | null> {
    this.search.cancelScheduled();
    const cachedReservation = this.findCachedPreparedReservation(request, token);
    if (!cachedReservation) return Promise.resolve(null);
    this.recordDiagnostic('start.prepare.begin', { token, synchronous: true });
    return this.claimCachedPreparedDraw(cachedReservation, token, options.includeEvent !== false);
  }

  private async acquireFairnessDrawOwnership(
    purpose: string,
    details: Readonly<Record<string, unknown>> = {}
  ): Promise<FairnessDrawOwnership | null> {
    this.recordDiagnostic('fairness.draw-lock.acquire.start', { purpose, ...details });
    const result = await acquireFairnessDrawLock();
    if (result.status === 'acquired') {
      this.recordDiagnostic('fairness.draw-lock.acquire.ready', { purpose, ...details });
      return result.ownership;
    }
    this.recordDiagnostic(result.status === 'busy' ? 'fairness.draw-lock.busy' : 'fairness.draw-lock.unavailable', {
      purpose,
      ...details,
    });
    return null;
  }

  private async releaseFairnessDrawOwnership(
    ownership: FairnessDrawOwnership | undefined,
    purpose: string,
    details: Readonly<Record<string, unknown>> = {}
  ): Promise<void> {
    if (!ownership) return;
    ownership.release();
    await ownership.released;
    this.recordDiagnostic('fairness.draw-lock.release', { purpose, ...details });
    this.flushDurableChangeNotification();
  }

  /**
   * Serialize every durable Fairness mutation with the same origin lock used
   * by an active draw. Callers that already own the lock use the direct store
   * helpers explicitly; this avoids treating an unrelated async callback in
   * the same document as a re-entrant operation.
   */
  private async withDurableStateMutation<T>(purpose: string, operation: () => Promise<T>): Promise<T> {
    // Web Locks serializes tabs, but it does not serialize callers in one
    // document when ifAvailable is used. Queue the local acquisition as well
    // so rapid input/policy events do not turn into spurious busy failures.
    return this.durable.run(() => this.withDurableStateMutationNow(purpose, operation));
  }

  private async withDurableStateMutationNow<T>(purpose: string, operation: () => Promise<T>): Promise<T> {
    // A same-tab round transition queues its cancellation before it queues a
    // participant/config mutation. Give that terminal operation a chance to
    // release the long-lived draw ownership; a genuinely active draw still
    // returns busy without touching durable state.
    if (this.reservations.ownsDraw) {
      await this.mutations.idle;
      if (this.reservations.ownsDraw) throw new FairnessStateBusyError();
    }
    const ownership = await this.acquireFairnessDrawOwnership(purpose);
    if (!ownership) throw new FairnessStateBusyError();
    try {
      this.durableMutationActive = true;
      await this.refreshDurableHistoryIfStale();
      await this.recoverClaimedReservationsWhileOwned(ownership);
      return await operation();
    } finally {
      this.durableMutationActive = false;
      await this.releaseFairnessDrawOwnership(ownership, purpose);
      this.flushDurableChangeNotification();
    }
  }

  private flushDurableChangeNotification(): void {
    if (this.durableMutationActive || this.reservations.ownsDraw || !this.durableChangeNotificationPending) return;
    this.durableChangeNotificationPending = false;
    this.notifyStateChanged();
  }

  private scheduleInterruptedRecoveryRetry(): void {
    if (this.shutdown || !supportsFairnessDrawLock() || this.recoveryRetryTimer !== null) return;
    this.recoveryRetryTimer = setTimeout(() => {
      this.recoveryRetryTimer = null;
      if (!this.loaded || this.reservations.ownsDraw) return;
      void this.withDurableStateMutation('interrupted-recovery-retry', async () => undefined).catch((error) => {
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
  private async refreshDurableHistoryIfStale(): Promise<boolean> {
    if (!this.loaded || this.reservations.ownsDraw) return false;
    const profileId = this.activeProfileId;
    const version = this.history.version;
    const snapshot = await this.history.changes(this.store, profileId);
    if (!snapshot || profileId !== this.activeProfileId || version !== this.history.version) return false;
    const reservations = await this.reservations.read(profileId);
    if (profileId !== this.activeProfileId || version !== this.history.version || this.reservations.ownsDraw)
      return false;
    this.history.install(snapshot);
    this.bindings.reset();
    this.invalidateSearchState(false);
    this.installReservations(reservations);
    this.available = true;
    this.error = null;
    this.recordDiagnostic('fairness.state-refresh', { eventCount: this.history.events.length });
    return true;
  }

  private installReservations(snapshot: ReservationSnapshot): boolean {
    const review = reviewReservations(snapshot, this.history);
    this.foreignActiveDraw = review.blocked;
    if (review.interrupted.length) this.scheduleInterruptedRecoveryRetry();
    return this.reservations.reconcile(review);
  }

  /** Ready and claimed states do not change the event-log revision. Fence
   * both versions so a late read cannot resurrect an invalidated reservation. */
  private async refreshDurableReservations(): Promise<boolean> {
    if (!this.loaded || this.reservations.ownsDraw || !this.store.loadReservations) return false;
    const profile = this.activeProfileId;
    const version = this.history.version;
    const revision = this.reservations.revision;
    const snapshot = await this.reservations.read(profile);
    if (
      profile !== this.activeProfileId ||
      version !== this.history.version ||
      revision !== this.reservations.revision ||
      this.reservations.ownsDraw
    )
      return false;
    const changed = this.installReservations(snapshot);
    if (changed) this.search.invalidate();
    return changed;
  }

  private async refreshDurableState(): Promise<boolean> {
    return (await this.refreshDurableHistoryIfStale()) || this.refreshDurableReservations();
  }

  private invalidateSearchState(discardReservations = true): void {
    this.search.invalidate();
    this.reservations.clear(discardReservations);
  }

  private currentInputsMatchKnownParticipants(): boolean {
    try {
      const rows = parseFairnessEntries(this.currentInputs, this.enabled || this.history.events.length > 0);
      // parseFairnessEntries skips malformed rows, so make that invalid-input
      // case explicit instead of treating it as an empty participant set.
      if (rows.length !== this.currentInputs.length) return false;

      const known = new Set<string>();
      for (const participant of this.history.projection.participants) {
        known.add(participantNameKey(participant.displayName));
        const pinned = this.history.manualRenames.get(participant.id);
        if (pinned) known.add(participantNameKey(pinned));
      }
      return rows.every((row) => row.memberNames.every((name) => known.has(participantNameKey(name))));
    } catch {
      return false;
    }
  }

  setCurrentParticipantInputs(inputs: readonly string[], suppressSync = false, skipInvalidation = false): void {
    const nextInputs = [...inputs];
    const changed = !sameStrings(this.currentInputs, nextInputs);
    this.currentInputs = nextInputs;
    if (suppressSync) {
      // Replay/bootstrap restoration is an authoritative caller-owned
      // snapshot, not a user mutation that should be retried after a peer
      // notification.
      if (changed) this.participantInputsDirty = false;
      return;
    }
    if (changed) {
      this.participantInputsDirty = true;
      if (!skipInvalidation) this.invalidateStart();
    }
    if (!this.enabled) return;

    if (!changed) return;

    const generation = this.search.generation;
    const inputSnapshot = nextInputs;

    void this.syncCurrentParticipants(
      false,
      inputSnapshot,
      undefined,
      this.enabled || this.history.events.length > 0,
      generation
    )
      .then(() => {
        if (sameStrings(this.currentInputs, inputSnapshot)) this.participantInputsDirty = false;
      })
      .catch((error) => {
        if (error instanceof FairnessCancelledError) return;
        if (isFairnessInputError(error)) this.error = getErrorMessage(error);
        else this.markUnavailable(error);
      });
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (enabled === this.enabled && (!enabled || this.available)) return;
    const notificationSequence = this.notifications.revision;
    if (!enabled) {
      this.invalidateSearchState();
      this.enabled = false;
      writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'false');
      if (this.notifications.revision === notificationSequence) this.notifyStateChanged();
      return;
    }

    try {
      this.invalidateSearchState();
      await this.ensureLoaded();
      this.available = true;
      this.error = null;
      this.enabled = true;
      // Persist the preference before participant synchronization can publish
      // a durable event, so every successful notification observes the final
      // enabled state.
      writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'true');
      const generation = this.search.generation;
      await this.syncCurrentParticipants(false, this.currentInputs, undefined, true, generation);
      this.search.executor.warmUp();
      if (this.notifications.revision === notificationSequence) this.notifyStateChanged();
    } catch (error) {
      if (error instanceof FairnessCancelledError) return;
      if (isFairnessInputError(error)) {
        this.enabled = false;
        this.error = getErrorMessage(error);
        writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'false');
      } else {
        this.markUnavailable(error);
      }
      throw new Error(getErrorMessage(error));
    }
  }

  async setMode(mode: FairnessMode): Promise<void> {
    if (!isFairnessMode(mode)) throw new Error('Fairness mode is invalid');
    if (this.mode === mode) return;
    this.mode = mode;
    writeLocalStorage(FAIRNESS_MODE_STORAGE_KEY, mode);
    this.notifyStateChanged();
  }

  async addParticipant(displayName: string): Promise<string> {
    const name = displayName.trim();
    if (!name || name.length > 512) throw new Error('Fairness participant name is invalid');
    await this.ensureLoaded();
    this.invalidateStart();
    let participantId = '';
    await this.withDurableStateMutation('participant-add', async () => {
      await this.mutations.run(async () => {
        await this.ensureOperational();
        const nameKey = participantNameKey(name);
        if (
          this.history.projection.participants.some(
            (participant) =>
              participantNameKey(participant.displayName) === nameKey ||
              participantNameKey(this.history.manualRenames.get(participant.id) ?? '') === nameKey
          )
        ) {
          throw new Error('Fairness participant name is already in use');
        }
        await this.ensureEpoch();
        participantId = this.createId('participant');
        const base = createBaseEvent('participantDiscovered', this.now, this.createId);
        await this.appendEventDirect({
          ...base,
          participantId,
          displayName: name,
          active: true,
          excluded: false,
        });
      });
    });
    return participantId;
  }

  async setParticipantActive(participantId: string, active: boolean): Promise<void> {
    await this.ensureLoaded();
    this.invalidateStart();
    await this.withDurableStateMutation('participant-active', async () => {
      await this.mutations.run(async () => {
        await this.ensureOperational();
        const participant = this.history.projection.participants.find((candidate) => candidate.id === participantId);
        if (!participant) throw new Error('Fairness participant was not found');
        if (participant.active === active) return;
        await this.ensureEpoch();
        const base = createBaseEvent('participantParticipationChanged', this.now, this.createId);
        await this.appendEventDirect({ ...base, participantId, active });
      });
    });
  }

  async createProfile(name: string): Promise<FairnessProfile> {
    const normalizedName = normalizeProfileName(name);
    await this.ensureLoaded();
    const profile: FairnessProfile = {
      id: this.createId('profile'),
      name: normalizedName,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    await this.withDurableStateMutation('profile-create', async () => {
      const saveProfile = this.store.saveProfile;
      if (!saveProfile) throw new Error('Fairness profiles are unavailable');
      await this.refreshProfiles();
      if (hasProfileName(this.profiles, normalizedName)) {
        throw new Error('Fairness profile name is already in use');
      }
      await saveProfile.call(this.store, profile);
      this.profiles = [...this.profiles, profile].sort(profileOrder);
      this.markDurableStateChanged();
    });
    return profile;
  }

  async renameProfile(profileId: string, name: string): Promise<void> {
    const normalizedName = normalizeProfileName(name);
    await this.ensureLoaded();
    const current = this.profiles.find((profile) => profile.id === profileId);
    if (!current) throw new Error('Fairness profile was not found');
    await this.withDurableStateMutation('profile-rename', async () => {
      const saveProfile = this.store.saveProfile;
      if (!saveProfile) throw new Error('Fairness profiles are unavailable');
      await this.refreshProfiles();
      const latest = this.profiles.find((profile) => profile.id === profileId);
      if (!latest) throw new Error('Fairness profile was not found');
      if (latest.name === normalizedName) return;
      if (hasProfileName(this.profiles, normalizedName, profileId)) {
        throw new Error('Fairness profile name is already in use');
      }
      const updated = { ...latest, name: normalizedName, updatedAt: this.now() };
      await saveProfile.call(this.store, updated);
      this.profiles = this.profiles.map((profile) => (profile.id === profileId ? updated : profile));
      this.markDurableStateChanged();
    });
  }

  private async saveNewProfile(profile: FairnessProfile, events: readonly FairnessEvent[]): Promise<void> {
    if (this.store.createProfileWithEvents) {
      await this.store.createProfileWithEvents(profile, events);
    } else {
      if (!this.store.saveProfile) throw new Error('Fairness profiles are unavailable');
      await this.store.saveProfile(profile);
      await this.store.replace(events, profile.id);
    }
    this.profiles = [...this.profiles, profile].sort(profileOrder);
    this.markDurableStateChanged();
  }

  async duplicateProfile(sourceProfileId: string, name: string): Promise<FairnessProfile> {
    const normalizedName = normalizeProfileName(name);
    await this.ensureLoaded();
    return this.withDurableStateMutation('profile-duplicate', async () => {
      await this.refreshProfiles();
      if (!this.profiles.some((candidate) => candidate.id === sourceProfileId)) {
        throw new Error('Fairness profile was not found');
      }
      if (hasProfileName(this.profiles, normalizedName)) {
        throw new Error('Fairness profile name is already in use');
      }
      const sourceEvents = await this.store.load(sourceProfileId);
      const sourceProjection = projectFairnessEvents(sourceEvents);
      const duplicate = {
        id: this.createId('profile'),
        name: normalizedName,
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      const epochId = this.createId('epoch');
      const events: FairnessEvent[] = [{ ...createBaseEvent('epochStarted', this.now, this.createId), epochId }];
      for (const participant of sourceProjection.participants) {
        const participantId = this.createId('participant');
        events.push({
          ...createBaseEvent('participantDiscovered', this.now, this.createId),
          participantId,
          displayName: participant.displayName,
          active: participant.active,
          excluded: participant.excluded,
        });
      }
      await this.saveNewProfile(duplicate, events);
      return duplicate;
    });
  }

  selectProfile(profileId: string): Promise<void> {
    // A profile switch changes the target of every subsequent local write.
    // Queue it with writes and other switches, without taking a cross-tab draw lock.
    return this.durable.run(() => this.selectProfileNow(profileId));
  }

  private async selectProfileNow(profileId: string): Promise<void> {
    await this.ensureLoaded();
    await this.refreshProfiles();
    if (profileId === this.activeProfileId) return;
    if (!this.profiles.some((profile) => profile.id === profileId)) {
      throw new Error('Fairness profile was not found');
    }
    await this.mutations.idle;
    if (this.reservations.ownsDraw) throw new FairnessStateBusyError();
    this.operationToken += 1;
    this.invalidateSearchState(false);
    this.activeProfileId = profileId;
    writeSessionStorage(FAIRNESS_ACTIVE_PROFILE_STORAGE_KEY, profileId);
    this.history.reset();
    this.bindings.reset();
    this.participantInputsDirty = true;
    this.reservations.claimed.clear();
    this.loaded = false;
    this.available = false;
    await this.ensureLoaded();
    this.notifyStateChanged();
  }

  async getState(options?: FairnessStateReadOptions): Promise<FairnessState> {
    try {
      await this.ensureLoaded();
      await this.durable.idle;
      await this.mutations.idle;
      await this.refreshDurableState();
      await this.refreshProfiles();
    } catch (error) {
      this.markUnavailable(error);
    }
    return createFairnessState(this.history.projection, {
      deferDrawDetails: options?.deferDrawDetails,
      available: this.available,
      enabled: this.enabled && this.available,
      mode: this.mode,
      activeProfileId: this.activeProfileId,
      profiles: this.profiles,
      error: this.error,
    });
  }

  async setParticipantExcluded(participantId: string, excluded: boolean): Promise<void> {
    this.pendingExclusionRequests.set(participantId, excluded);
    this.invalidateStart();
    try {
      await this.withDurableStateMutation('participant-exclusion', async () => {
        await this.mutations.run(async () => {
          let participant = this.history.projection.participants.find((candidate) => candidate.id === participantId);
          if (participant?.excluded === excluded) return;
          await this.ensureOperational();
          participant = this.history.projection.participants.find((candidate) => candidate.id === participantId);
          if (!participant) throw new Error('Fairness participant was not found');
          if (participant.excluded === excluded) return;
          await this.ensureEpoch();
          const base = createBaseEvent('participantExclusionChanged', this.now, this.createId);
          await this.appendEventDirect({ ...base, participantId, excluded });
        });
      });
    } finally {
      if (this.pendingExclusionRequests.get(participantId) === excluded) {
        this.pendingExclusionRequests.delete(participantId);
      }
    }
  }

  async renameParticipant(participantId: string, displayName: string): Promise<void> {
    const trimmedName = displayName.trim();
    if (!trimmedName || trimmedName.length > 512) throw new Error('Fairness participant name is invalid');
    this.pendingRenameRequests.set(participantId, trimmedName);
    this.invalidateStart();
    try {
      await this.withDurableStateMutation('participant-rename', async () => {
        await this.mutations.run(async () => {
          let participant = this.history.projection.participants.find((candidate) => candidate.id === participantId);
          if (participant?.displayName === trimmedName) return;
          await this.ensureOperational();
          participant = this.history.projection.participants.find((candidate) => candidate.id === participantId);
          if (!participant) throw new Error('Fairness participant was not found');
          if (participant.displayName === trimmedName) return;
          if (
            this.history.projection.participants.some(
              (candidate) =>
                candidate.id !== participantId &&
                (participantNameKey(candidate.displayName) === participantNameKey(trimmedName) ||
                  participantNameKey(this.history.manualRenames.get(candidate.id) ?? '') ===
                    participantNameKey(trimmedName))
            )
          ) {
            throw new Error('Fairness participant name is already in use');
          }
          await this.ensureEpoch();
          const rawInput = this.bindings.memberName(participantId);
          const base = createBaseEvent('participantRenamed', this.now, this.createId);
          await this.appendEventDirect({
            ...base,
            participantId,
            displayName: trimmedName,
            ...(rawInput ? { rawInput } : {}),
          });
        });
      });
    } finally {
      if (this.pendingRenameRequests.get(participantId) === trimmedName) {
        this.pendingRenameRequests.delete(participantId);
      }
    }
  }

  async startNewEpoch(): Promise<void> {
    this.invalidateStart();
    await this.withDurableStateMutation('epoch-start', async () => {
      await this.ensureOperational();
      await this.syncCurrentParticipants(
        false,
        this.currentInputs,
        undefined,
        this.enabled || this.history.events.length > 0,
        undefined,
        true
      );
      await this.mutations.run(async () => {
        const base = createBaseEvent('epochStarted', this.now, this.createId);
        await this.appendEventDirect({ ...base, epochId: this.createId('epoch') });
      });
    });
  }

  async voidDraw(drawId: string): Promise<void> {
    await this.ensureLoaded();
    this.invalidateStart();
    await this.withDurableStateMutation('draw-void', async () => {
      await this.ensureOperational();
      const current = this.history.projection.draws.find((candidate) => candidate.id === drawId);
      if (!current) throw new Error('Fairness draw was not found');
      if (current.status === 'voided') return;
      if (current.status !== 'confirmed') throw new Error('Only a confirmed fairness draw can be voided');
      await this.mutations.run(async () => {
        const draw = this.history.projection.draws.find((candidate) => candidate.id === drawId);
        if (!draw || draw.status === 'voided') return;
        if (draw.status !== 'confirmed') throw new Error('Only a confirmed fairness draw can be voided');
        const base = createBaseEvent('drawVoided', this.now, this.createId);
        await this.appendEventDirect({ ...base, drawId, reason: 'Voided by user' });
      });
    });
  }

  async exportData(): Promise<FairnessExport> {
    await this.ensureLoaded();
    await this.durable.idle;
    await this.mutations.idle;
    await this.refreshDurableState();
    await this.refreshProfiles();
    const profile = this.profiles.find((candidate) => candidate.id === this.activeProfileId);
    return createFairnessExport(
      this.history.events,
      this.mode,
      profile ? { name: profile.name, createdAt: profile.createdAt, updatedAt: profile.updatedAt } : undefined
    );
  }

  async importData(value: unknown): Promise<void> {
    this.invalidateStart();
    const data = validateFairnessExport(typeof value === 'string' ? this.parseJson(value) : value);
    await this.ensureLoaded();
    if (!this.available) throw new Error(this.error ?? DEFAULT_RECENT_ERROR);

    const importedName = normalizeProfileName(
      data.profile?.name ?? `Imported ${new Date(this.now()).toLocaleDateString()}`
    );
    const profile = await this.withDurableStateMutation('fairness-import', async () => {
      await this.refreshProfiles();
      const importedProfile = {
        id: this.createId('profile'),
        name: uniqueImportedProfileName(this.profiles, importedName),
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      await this.saveNewProfile(importedProfile, data.events);
      this.mode = data.mode;
      writeLocalStorage(FAIRNESS_MODE_STORAGE_KEY, this.mode);
      return importedProfile;
    });
    await this.selectProfile(profile.id);
  }

  async clearData(): Promise<void> {
    this.invalidateStart();
    await this.ensureLoaded();
    if (!this.available) throw new Error(this.error ?? DEFAULT_RECENT_ERROR);
    await this.withDurableStateMutation('fairness-clear', async () => {
      await this.mutations.run(async () => {
        try {
          await this.store.clear(this.activeProfileId);
        } catch (error) {
          this.markUnavailable(error);
          throw error;
        }
        this.history.reset(true);
        this.foreignActiveDraw = false;
        this.bindings.reset();
        this.pendingExclusionRequests.clear();
        this.pendingRenameRequests.clear();
        this.reservations.clear();
        this.reservations.claimed.clear();
        this.markDurableStateChanged();
      });
    });
  }

  prepareDraw(
    request: FairnessStartRequest,
    token: number,
    options: FairnessPrepareDrawOptions = {}
  ): Promise<FairnessPreparedDraw> {
    this.search.cancelScheduled();
    this.recordDiagnostic('start.prepare.begin', { token });
    const includeEvent = options.includeEvent !== false;
    try {
      const cachedReservation = this.findCachedPreparedReservation(request, token);
      if (cachedReservation) {
        return this.claimCachedPreparedDraw(cachedReservation, token, includeEvent);
      }
    } catch (error) {
      return Promise.reject(error);
    }
    return this.prepareDrawSlow(snapshotRequest(request), token, options);
  }

  private async prepareDrawSlow(
    request: FairnessStartRequest,
    token: number,
    options: FairnessPrepareDrawOptions
  ): Promise<FairnessPreparedDraw> {
    const includeEvent = options.includeEvent !== false;
    await this.ensureLoaded();
    await this.durable.idle;
    await this.mutations.idle;
    await this.refreshDurableState();
    if (this.foreignActiveDraw) throw new FairnessStateBusyError();
    const context = await this.createSearchContext(request, token);
    const { syncedInputs, totalCount } = context;
    let seed = getRequestedRoundSeed(request);
    let drawId: string | null = null;
    const getDrawId = (): string => {
      if (drawId === null) drawId = this.createId('draw');
      return drawId;
    };
    let preparedEvent: FairnessDrawPreparedEvent | null = null;

    try {
      const durableReservation = this.findDurableReservation(
        context,
        seed,
        request.allowPersistedReservationSeed === true
      );
      if (durableReservation) {
        return this.claimCachedPreparedDraw({ context, reservation: durableReservation }, token, includeEvent);
      }

      this.assertCurrent(token);
      const candidate = await this.prepareCandidate(context, seed);
      this.assertCurrent(token);
      this.search.assertCurrent(context.generation);
      this.search.consume(context);
      seed = candidate.seed;
      const reservation = await this.ensureDurableReservation(context, candidate);
      if (reservation) return this.claimCachedPreparedDraw({ context, reservation }, token, includeEvent);
      const event = this.createPreparedEventFromDraft(getDrawId(), candidate.draft);
      preparedEvent = event;
      await this.appendPreparedEventIfCurrent(context, token, event);
      return {
        drawId: event.drawId,
        seed,
        event: includeEvent ? clone(event) : event,
        ...expectedWinners(context, candidate),
        operationToken: token,
        key: context.key,
        generation: context.generation,
      };
    } catch (error) {
      if (error instanceof FairnessCancelledError) throw error;
      if (!preparedEvent) {
        try {
          preparedEvent = this.createPreparedEvent(request, seed, syncedInputs, totalCount, getDrawId(), true);
        } catch {
          // A storage or cancellation failure should not mask the original
          // search error or prevent the legacy race path from continuing.
        }
      }
      await this.recordFailedDraw(getDrawId(), getErrorMessage(error), preparedEvent).catch(() => undefined);
      throw error;
    }
  }

  async confirmDraw(
    drawId: string,
    winnerMarbleIds: readonly number[],
    token: number | null,
    expectedWinnerParticipantIds: readonly string[] | null = null,
    expectedWinnerMarbleIds: readonly number[] | null = null,
    expectedWinnerEntryIds: readonly string[] | null = null
  ): Promise<FairnessConfirmationResult> {
    await this.ensureLoaded();
    if (!this.available) return { confirmed: false, reason: this.error ?? DEFAULT_RECENT_ERROR };
    return this.mutations.run(async () => {
      const draw = this.history.projection.draws.find((candidate) => candidate.id === drawId);
      if (!draw || draw.status !== 'prepared') return { confirmed: false, reason: 'Fairness draw is not prepared' };
      if (token !== null && !this.isStartCurrent(token)) {
        await this.finalizeClaimedReservation(drawId, {
          ...createBaseEvent('drawCancelled', this.now, this.createId),
          drawId,
          reason: 'Fairness draw was cancelled before confirmation',
        });
        return { confirmed: false, reason: 'Fairness draw was cancelled' };
      }

      const winners = mapWinnerMarbles(winnerMarbleIds, draw.entries, draw.members) ?? [];
      const reason = verificationFailure(
        winners,
        expectedWinnerEntryIds,
        expectedWinnerParticipantIds,
        expectedWinnerMarbleIds,
        this.reservations.claimed.get(drawId)?.verifiedMarble
      );
      if (reason) {
        await this.finalizeClaimedReservation(drawId, {
          ...createBaseEvent('drawFailed', this.now, this.createId),
          drawId,
          reason,
        });
        return { confirmed: false, reason };
      }
      await this.finalizeClaimedReservation(drawId, {
        ...createBaseEvent('drawConfirmed', this.now, this.createId),
        drawId,
        winners,
      });
      this.invalidateSearchState();
      return { confirmed: true };
    });
  }

  async cancelDraw(drawId: string, reason = 'Fairness draw was cancelled'): Promise<void> {
    await this.ensureLoaded();
    if (!this.available) return;
    await this.mutations.run(async () => {
      const draw = this.history.projection.draws.find((candidate) => candidate.id === drawId);
      if (!draw || draw.status !== 'prepared') return;
      await this.finalizeClaimedReservation(drawId, {
        ...createBaseEvent('drawCancelled', this.now, this.createId),
        drawId,
        reason,
      });
    });
  }

  /**
   * Record an ordinary draw without applying the strict policy. This is kept
   * off the start path's critical section so fairness storage failures cannot
   * prevent the legacy roulette from starting.
   */
  async prepareUnconstrainedDraw(request: FairnessStartRequest): Promise<FairnessPreparedDraw | null> {
    request = snapshotRequest(request);
    await this.ensureLoaded();
    if (!this.available) return null;
    // Keep participant synchronization and the ordinary prepared event in a
    // single origin-serialized operation. Otherwise another tab could append
    // a policy event between the snapshot and this draw's durable record.
    await this.mutations.idle;
    return this.withDurableStateMutation('unconstrained-draw', async () => {
      const syncedInputs = await this.syncCurrentParticipants(
        true,
        request.participantInputs,
        undefined,
        this.enabled || this.history.events.length > 0,
        undefined,
        true
      );

      const setup = getSimulationParticipantSetup(request.participantInputs);
      if (!setup || setup.totalCount <= 0 || setup.totalCount > MAX_MARBLES) return null;
      const preparedEvent = this.createPreparedEvent(
        request,
        request.currentSeed,
        syncedInputs,
        setup.totalCount,
        this.createId('draw'),
        false
      );
      await this.mutations.run(async () => {
        await this.appendEventDirect(preparedEvent);
      });
      return {
        drawId: preparedEvent.drawId,
        key: '',
        generation: this.search.generation,
        seed: preparedEvent.seed,
        event: clone(preparedEvent),
        expectedWinnerEntryIds: null,
        expectedWinnerParticipantIds: null,
        expectedWinnerMarbleIds: null,
        operationToken: 0,
      };
    });
  }

  private parseJson(value: string): unknown {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw new Error('Fairness import is not valid JSON');
    }
  }

  /** The caller owns the origin lock and has refreshed history inside it.
   * Use the same reservation read for recovery and write deduplication. */
  private async recoverClaimedReservationsWhileOwned(
    ownership: FairnessDrawOwnership
  ): Promise<readonly FairnessReservationRecord[]> {
    const profile = this.activeProfileId;
    const snapshot = await this.reservations.read(profile);
    this.foreignActiveDraw = snapshot.quarantined;
    if (
      !snapshot.records.some(
        (r) => r.state === 'claimed' || this.history.prepared(r.drawId) || this.history.hasTerminal(r.drawId)
      )
    )
      return snapshot.records;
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
          (phase, details) => this.recordDiagnostic(phase, details)
        );
        if (changed) this.markDurableStateChanged();
      } catch (error) {
        this.markUnavailable(error);
        throw error;
      }
      review = reviewReservations(await this.reservations.read(profile), this.history);
    }
    this.foreignActiveDraw = review.blocked;
    this.reservations.reconcile(review);
    return [...review.ready.values()];
  }

  private async ensureProfiles(): Promise<void> {
    const loadProfiles = this.store.loadProfiles;
    if (!loadProfiles) {
      this.profiles = [
        {
          id: DEFAULT_FAIRNESS_PROFILE_ID,
          name: DEFAULT_FAIRNESS_PROFILE_NAME,
          createdAt: 0,
          updatedAt: 0,
        },
      ];
      this.activeProfileId = DEFAULT_FAIRNESS_PROFILE_ID;
      return;
    }
    let profiles = await loadProfiles.call(this.store);
    if (profiles.length === 0) {
      const profile: FairnessProfile = {
        id: DEFAULT_FAIRNESS_PROFILE_ID,
        name: DEFAULT_FAIRNESS_PROFILE_NAME,
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      await this.store.saveProfile?.(profile);
      profiles = [profile];
    }
    this.profiles = profiles.map((profile) => ({ ...profile }));
    if (!this.profiles.some((profile) => profile.id === this.activeProfileId)) {
      this.activeProfileId = this.profiles[0].id;
      writeSessionStorage(FAIRNESS_ACTIVE_PROFILE_STORAGE_KEY, this.activeProfileId);
    }
  }

  private async refreshProfiles(): Promise<boolean> {
    if (!this.store.loadProfiles) return false;
    const next = (await this.store.loadProfiles()).map((profile) => ({ ...profile }));
    const changed =
      next.length !== this.profiles.length ||
      next.some((profile, index) => {
        const current = this.profiles[index];
        return (
          !current ||
          current.id !== profile.id ||
          current.name !== profile.name ||
          current.updatedAt !== profile.updatedAt
        );
      });
    if (changed) this.profiles = next;
    return changed;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = (async () => {
      try {
        await this.ensureProfiles();
        const [snapshot, records] = await Promise.all([
          loadHistorySnapshot(this.store, this.activeProfileId),
          this.reservations.read(this.activeProfileId),
        ]);
        this.history.install(snapshot);
        this.bindings.reset();
        const review = reviewReservations(records, this.history);
        this.foreignActiveDraw = review.blocked;
        this.reservations.reconcile(review);
        if (review.interrupted.length) await this.tryRecoverAtStartup(review.interrupted.length);
        this.available = true;
        this.error = null;
      } catch (error) {
        this.markUnavailable(error);
        throw error;
      } finally {
        this.loaded = true;
        this.loadingPromise = null;
      }
    })();
    return this.loadingPromise;
  }

  private async tryRecoverAtStartup(reservationCount: number): Promise<void> {
    const ownership = await this.acquireFairnessDrawOwnership('interrupted-recovery', { reservationCount });
    if (!ownership) {
      this.scheduleInterruptedRecoveryRetry();
      return;
    }
    try {
      // A peer may have finalized its claim since the initial snapshot.
      const newer = await this.history.changes(this.store, this.activeProfileId);
      if (newer) this.history.install(newer);
      await this.recoverClaimedReservationsWhileOwned(ownership);
    } finally {
      await this.releaseFairnessDrawOwnership(ownership, 'interrupted-recovery', { reservationCount });
    }
  }

  private async ensureOperational(): Promise<void> {
    await this.ensureLoaded();
    if (this.shutdown) throw new FairnessCancelledError();
    if (!this.available || !this.enabled) throw new Error(this.error ?? 'Fairness is not enabled');
  }

  private async ensureEpoch(): Promise<void> {
    if (this.history.projection.currentEpochId) return;
    const base = createBaseEvent('epochStarted', this.now, this.createId);
    await this.appendEventDirect({ ...base, epochId: this.createId('epoch') });
  }

  private async syncCurrentParticipants(
    force = false,
    inputs: readonly string[] = this.currentInputs,
    token?: number,
    parseGroups = this.enabled || this.history.events.length > 0,
    generation?: number,
    durableStateOwned = false
  ): Promise<SyncedEntry[]> {
    if (!force && !this.enabled) return [];
    await this.ensureLoaded();
    if (!this.available) throw new Error(this.error ?? DEFAULT_RECENT_ERROR);
    if (generation !== undefined) this.search.assertCurrent(generation);
    const rows = parseFairnessEntries(inputs, parseGroups);

    const operation = () =>
      this.mutations.run(async () => {
        if (generation !== undefined) this.search.assertCurrent(generation);
        if (token !== undefined) this.assertCurrent(token);
        if (!force && !this.enabled) return [];
        await this.ensureEpoch();
        const syncedInputs = await this.syncCurrentParticipantsNow(rows, token, generation);
        this.error = null;
        if (generation !== undefined) this.search.assertCurrent(generation);
        if (token !== undefined) this.assertCurrent(token);
        return syncedInputs;
      });
    return durableStateOwned ? operation() : this.withDurableStateMutation('participant-sync', operation);
  }

  private async syncCurrentParticipantsNow(
    rows: readonly ParsedFairnessEntry[],
    token?: number,
    generation?: number
  ): Promise<SyncedEntry[]> {
    const plan = this.bindings.plan(rows, this.history.projection, this.history.manualRenames, this.now, this.createId);
    if (generation !== undefined) this.search.assertCurrent(generation);
    if (token !== undefined) this.assertCurrent(token);
    await this.appendEventsDirect(plan.changes);
    if (generation !== undefined) this.search.assertCurrent(generation);
    if (token !== undefined) this.assertCurrent(token);
    plan.commit();
    return plan.entries;
  }

  private async createSearchContext(
    request: FairnessStartRequest,
    token?: number,
    generation = this.search.generation
  ): Promise<FairnessSearchContext> {
    await this.ensureOperational();
    const cached = this.search.lookup(request, generation);
    if (cached) {
      if (token !== undefined) this.assertCurrent(token);
      return cached;
    }
    this.search.assertCurrent(generation);
    if (token !== undefined) this.assertCurrent(token);

    const syncedInputs = await this.syncCurrentParticipants(
      true,
      request.participantInputs,
      token,
      undefined,
      generation
    );
    if (sameStrings(this.currentInputs, request.participantInputs)) this.participantInputsDirty = false;
    this.search.assertCurrent(generation);
    if (token !== undefined) this.assertCurrent(token);

    const context = buildSearchContext(
      request,
      syncedInputs,
      this.history.projection,
      this.activeProfileId,
      this.search.executor.stepLimit,
      generation
    );
    return this.search.remember(context);
  }

  private createPreparedDrawDraft(
    request: FairnessStartRequest,
    seed: Seed,
    syncedInputs: readonly SyncedEntry[],
    totalCount: number,
    fairnessEnabledAtDraw: boolean
  ): PreparedDrawDraft {
    return buildDrawDraft(
      request,
      seed,
      syncedInputs,
      totalCount,
      fairnessEnabledAtDraw,
      this.history.projection,
      this.createId
    );
  }

  private createPreparedEventFromDraft(drawId: string, draft: PreparedDrawDraft): FairnessDrawPreparedEvent {
    return {
      ...draft,
      ...createBaseEvent('drawPrepared', this.now, this.createId),
      drawId,
    };
  }

  private prepareCandidate(context: FairnessSearchContext, requestedSeed: Seed): Promise<SearchCandidate> {
    return this.search.prepare(context, requestedSeed, (seed) =>
      this.createPreparedDrawDraft(context.request, seed, context.syncedInputs, context.totalCount, true)
    );
  }

  private createPreparedEvent(
    request: FairnessStartRequest,
    seed: Seed,
    syncedInputs: readonly SyncedEntry[],
    totalCount: number,
    drawId: string,
    fairnessEnabledAtDraw: boolean
  ): FairnessDrawPreparedEvent {
    return this.createPreparedEventFromDraft(
      drawId,
      this.createPreparedDrawDraft(request, seed, syncedInputs, totalCount, fairnessEnabledAtDraw)
    );
  }

  private findDurableReservation(
    context: FairnessSearchContext,
    requestedSeed: Seed,
    allowPersistedSeed = false
  ): DurableFairnessReservation | null {
    return this.reservations.find(context, this.history.projection, requestedSeed, allowPersistedSeed);
  }

  private findCachedPreparedReservation(
    request: FairnessStartRequest,
    token: number
  ): { context: FairnessSearchContext; reservation: DurableFairnessReservation } | null {
    if (this.shutdown || !this.loaded || !this.available || !this.enabled) return null;
    const context = this.search.lookup(request);
    if (!context) return null;
    this.assertCurrent(token);
    const reservation = this.findDurableReservation(
      context,
      getRequestedRoundSeed(request),
      request.allowPersistedReservationSeed === true
    );
    return reservation ? { context, reservation } : null;
  }

  private async cancelClaimedReservationBeforeStart(
    context: FairnessSearchContext,
    reservation: DurableFairnessReservation,
    ownership: FairnessDrawOwnership
  ): Promise<void> {
    const preparedEvent = this.createPreparedEventFromDraft(reservation.drawId, reservation.draft);
    const terminalEvent: FairnessDrawCancelledEvent = {
      ...createBaseEvent('drawCancelled', this.now, this.createId),
      drawId: reservation.drawId,
      reason: 'Fairness draw was cancelled before start',
    };
    let finalized = false;
    try {
      const finalizeReservation = this.store.finalizeReservation;
      const recoverClaimedReservation = this.store.recoverClaimedReservation;
      if (finalizeReservation) {
        await finalizeReservation.call(
          this.store,
          reservation.reservationId,
          preparedEvent,
          terminalEvent,
          getReservationIdentity(reservation)
        );
      } else if (recoverClaimedReservation) {
        await recoverClaimedReservation.call(
          this.store,
          reservation.reservationId,
          preparedEvent,
          terminalEvent,
          getReservationIdentity(reservation)
        );
      } else {
        throw new Error('Fairness reservation cancellation is unavailable');
      }
      finalized = true;
      await this.mutations.run(async () => {
        const preparedInstalled = this.history.prepared(terminalEvent.drawId);
        // A cancellation can observe invalidation after ready -> claimed but
        // before materialization. Apply the prepared snapshot in that narrow
        // case; normal cached Start has already installed it and only needs
        // the terminal event.
        this.applyAlreadyPersistedEvents(preparedInstalled ? [terminalEvent] : [preparedEvent, terminalEvent]);
      });
    } catch (error) {
      this.markUnavailable(error);
      throw error;
    } finally {
      // This operation owns the claim even when the terminal transaction
      // fails. Keep the durable claimed record for later crash recovery, but
      // never leave this tab's lock or in-memory ownership stuck forever.
      this.reservations.claimed.delete(reservation.drawId);
      await this.releaseFairnessDrawOwnership(ownership, 'cancel-before-start', {
        drawId: reservation.drawId,
        reservationId: reservation.reservationId,
        finalized,
      });
    }
    this.recordDiagnostic('reservation.cancelled-before-start', {
      generation: context.generation,
      key: context.key,
      seed: reservation.seed,
      reservationId: reservation.reservationId,
    });
  }

  private claimCachedPreparedDraw(
    cachedReservation: { context: FairnessSearchContext; reservation: DurableFairnessReservation },
    token: number,
    includeEvent: boolean
  ): Promise<FairnessPreparedDraw> {
    const { context, reservation } = cachedReservation;
    const claimReservation = this.store.claimReservation;
    if (!claimReservation) {
      return Promise.resolve(this.claimDurableReservation(context, reservation, token, includeEvent));
    }

    return this.durable.run(async () => {
      this.search.assertCurrent(context.generation);
      this.assertCurrent(token);
      if (this.reservations.ownsDraw) throw new FairnessStateBusyError();
      const ownership = await this.acquireFairnessDrawOwnership('start', {
        key: context.key,
        generation: context.generation,
        seed: reservation.seed,
        reservationId: reservation.reservationId,
      });
      if (!ownership) throw new FairnessCancelledError();

      // The cache belongs to this tab, while the event log is shared by every
      // tab. Re-check the durable history while the draw lock is held, before
      // changing ready -> claimed. A stale tab must cancel and refresh rather
      // than claiming a reservation prepared from an older projection.
      try {
        if (await this.refreshDurableHistoryIfStale()) throw new FairnessStaleStateError();
        await this.recoverClaimedReservationsWhileOwned(ownership);
        if (this.foreignActiveDraw) throw new FairnessStateBusyError();
        this.search.assertCurrent(context.generation);
        this.assertCurrent(token);
      } catch (error) {
        await this.releaseFairnessDrawOwnership(
          ownership,
          error instanceof FairnessStaleStateError ? 'stale-state' : 'freshness-failed',
          {
            key: context.key,
            generation: context.generation,
            reservationId: reservation.reservationId,
          }
        );
        throw error;
      }

      let status: Awaited<ReturnType<NonNullable<typeof claimReservation>>>;
      try {
        status = await claimReservation.call(
          this.store,
          reservation.reservationId,
          getReservationIdentity(reservation)
        );
      } catch (error) {
        await this.releaseFairnessDrawOwnership(ownership, 'claim-failed', {
          key: context.key,
          generation: context.generation,
          reservationId: reservation.reservationId,
        });
        if (isCancellationError(error)) throw error;
        this.markUnavailable(error);
        throw error;
      }

      if (status !== 'claimed') {
        await this.releaseFairnessDrawOwnership(ownership, 'claim-conflict', {
          generation: context.generation,
          key: context.key,
          seed: reservation.seed,
          reservationId: reservation.reservationId,
          status,
        });
        this.reservations.remove(reservation.reservationId);
        this.recordDiagnostic('reservation.claim-conflict', {
          generation: context.generation,
          key: context.key,
          seed: reservation.seed,
          reservationId: reservation.reservationId,
          status,
        });
        throw new FairnessCancelledError();
      }
      this.reservations.remove(reservation.reservationId);
      // Publish the private ready -> claimed transition immediately. Peers
      // must stop treating this reservation as reusable while the active draw
      // continues to hold the long-lived origin lock.
      this.notifications.publish();
      try {
        this.search.assertCurrent(context.generation);
        this.assertCurrent(token);
        return this.claimDurableReservation(context, reservation, token, includeEvent, ownership);
      } catch (error) {
        // The claim is already durable. Whether invalidation or a
        // materialization error caused the failure, this operation is the
        // owner and must terminalize the pre-start draw before releasing the
        // origin lock; otherwise a claimed record can linger until reload.
        await this.cancelClaimedReservationBeforeStart(context, reservation, ownership).catch(() => undefined);
        throw error;
      }
    });
  }

  private createPrecomputedPlan(
    context: Pick<FairnessSearchContext, 'key' | 'generation'>,
    fallbackSeed: Seed,
    reservation: DurableFairnessReservation | null
  ): FairnessPrecomputedPlan {
    return {
      key: context.key,
      generation: context.generation,
      seed: reservation?.seed ?? fallbackSeed,
      ...(reservation ? { reservationId: reservation.reservationId } : {}),
    };
  }

  private async ensureDurableReservation(
    context: FairnessSearchContext,
    result: SearchCandidate
  ): Promise<DurableFairnessReservation | null> {
    const reserve = this.store.reserve;
    if (!reserve || !this.store.discardReadyReservation) return null;
    this.search.assertCurrent(context.generation);

    const requestedSeed = result.seed;
    const identity = context.mustSearch
      ? `${context.generation}:${context.key}`
      : `${context.generation}:${context.key}:${typeof result.seed}:${String(result.seed)}`;
    const pending = this.reservationWrites.get(identity);
    if (pending) return pending;

    const existing = this.findDurableReservation(context, requestedSeed);
    if (existing && (context.mustSearch || existing.seed === result.seed)) return existing;

    // A strict fast-path reservation is tied to the physical seed of this
    // logical round. If that seed changed (for example after an explicit
    // Shuffle), remove the older same-policy reservation instead of leaving
    // two physical rounds eligible for a later claim.
    if (!context.mustSearch) this.reservations.discardOtherSeeds(context, result.seed);

    const reservation: DurableFairnessReservation = {
      profileId: this.activeProfileId,
      reservationId: this.createId('reservation'),
      drawId: this.createId('draw'),
      key: context.key,
      seed: result.seed,
      winnerMarbleIds: [...result.winnerMarbleIds],
      winnerEntryIds: [...result.winnerEntryIds],
      rulesetVersion: FAIRNESS_SIMULATION_RULESET_VERSION,
      state: 'ready',
      draft: result.draft,
    };
    this.recordDiagnostic('reservation.start', {
      generation: context.generation,
      key: context.key,
      seed: result.seed,
      reservationId: reservation.reservationId,
    });
    // Speculative writes share the same origin lock as interactive edits.
    // Serialize just the write, keeping the potentially long search outside
    // the queue. An edit can supersede this plan while it waits for its turn.
    const write = this.durable.run(async () => {
      this.search.assertCurrent(context.generation);
      const ownership = await this.acquireFairnessDrawOwnership('reservation-write', {
        generation: context.generation,
        key: context.key,
        seed: result.seed,
        reservationId: reservation.reservationId,
      });
      if (!ownership) throw new FairnessCancelledError();
      try {
        if (await this.refreshDurableHistoryIfStale()) throw new FairnessStaleStateError();
        const records = await this.recoverClaimedReservationsWhileOwned(ownership);
        if (this.foreignActiveDraw) throw new FairnessStateBusyError();
        this.search.assertCurrent(context.generation);
        const persisted = this.reservations.selectForWrite(records, context, this.history.projection, result.seed);
        this.search.assertCurrent(context.generation);
        if (persisted) return persisted;
        await reserve.call(this.store, reservation);
      } catch (error) {
        if (!isCancellationError(error)) this.markUnavailable(error);
        throw error;
      } finally {
        await this.releaseFairnessDrawOwnership(ownership, 'reservation-write', {
          generation: context.generation,
          key: context.key,
          reservationId: reservation.reservationId,
        });
      }
      try {
        this.search.assertCurrent(context.generation);
      } catch (error) {
        this.reservations.discard(reservation);
        throw error;
      }
      this.reservations.remember(reservation);
      // Reservation state is private to the control plane, so publish it to
      // peers without emitting a same-document public state refresh. It does
      // not advance the event-log history stamp.
      this.notifications.publish();
      this.recordDiagnostic('reservation.ready', {
        generation: context.generation,
        key: context.key,
        seed: result.seed,
        reservationId: reservation.reservationId,
      });
      return reservation;
    });
    this.reservationWrites.set(identity, write);
    void write.then(
      () => {
        if (this.reservationWrites.get(identity) === write) this.reservationWrites.delete(identity);
      },
      () => {
        if (this.reservationWrites.get(identity) === write) this.reservationWrites.delete(identity);
      }
    );
    return write;
  }

  private claimDurableReservation(
    context: FairnessSearchContext,
    reservation: DurableFairnessReservation,
    token: number,
    includeEvent = true,
    ownership?: FairnessDrawOwnership
  ): FairnessPreparedDraw {
    this.search.assertCurrent(context.generation);
    this.assertCurrent(token);
    const event = this.createPreparedEventFromDraft(reservation.drawId, reservation.draft);
    // The draft is coordinator-owned and never exposed. Keep the event object
    // as the in-memory history record and only clone the public return value;
    // this removes a second full snapshot copy from the prepared Start path.
    this.history.claim(event);
    this.reservations.remove(reservation.reservationId);
    this.reservations.claimed.set(event.drawId, {
      reservationId: reservation.reservationId,
      identity: getReservationIdentity(reservation),
      event,
      persisted: false,
      verifiedMarble: reservation.winnerMarbleIds[context.request.winnerRange.end],
      ...(ownership ? { ownership } : {}),
    });
    this.recordDiagnostic('reservation.claim', {
      generation: context.generation,
      key: context.key,
      seed: reservation.seed,
      reservationId: reservation.reservationId,
    });
    return {
      drawId: event.drawId,
      key: context.key,
      generation: context.generation,
      reservationId: reservation.reservationId,
      seed: reservation.seed,
      event: includeEvent ? clone(event) : event,
      ...expectedWinners(context, reservation),
      operationToken: token,
    };
  }

  private async finalizeClaimedReservation(
    drawId: string,
    terminalEvent: FairnessReservationTerminalEvent
  ): Promise<void> {
    const claimed = this.reservations.claimed.get(drawId);
    if (!claimed) {
      await this.finalizeUnclaimedDraw(drawId, terminalEvent);
      return;
    }

    const finalizeReservation = this.store.finalizeReservation;
    if (finalizeReservation) {
      this.recordDiagnostic('draw.finalize.start', {
        drawId,
        reservationId: claimed.reservationId,
      });
      try {
        await finalizeReservation.call(
          this.store,
          claimed.reservationId,
          claimed.event,
          terminalEvent,
          claimed.identity
        );
      } catch (error) {
        // The transaction is all-or-nothing. If it failed, the durable
        // claimed record remains available for a later interrupted recovery,
        // but this document must not retain a lock that can block the origin
        // forever.
        this.reservations.claimed.delete(drawId);
        await this.releaseFairnessDrawOwnership(claimed.ownership, 'finalize-failed', {
          drawId,
          reservationId: claimed.reservationId,
        });
        this.markUnavailable(error);
        throw error;
      }
      try {
        this.applyAlreadyPersistedEvents([terminalEvent]);
      } finally {
        claimed.persisted = true;
        this.reservations.claimed.delete(drawId);
        await this.releaseFairnessDrawOwnership(claimed.ownership, 'finalize', {
          drawId,
          reservationId: claimed.reservationId,
        });
      }
      this.recordDiagnostic('draw.finalize.ready', {
        drawId,
        reservationId: claimed.reservationId,
      });
      return;
    }

    let finalized = false;
    try {
      if (!claimed.persisted) {
        await this.store.append(claimed.event, this.activeProfileId);
        claimed.persisted = true;
      }
      await this.appendEventDirect(terminalEvent);
      await this.store.removeReservation?.(claimed.reservationId);
      finalized = true;
    } catch (error) {
      this.markUnavailable(error);
      throw error;
    } finally {
      // The fallback is retained for injected/legacy stores. Release local
      // ownership after any attempted terminalization so a storage failure
      // cannot strand this document's origin lock.
      this.reservations.claimed.delete(drawId);
      await this.releaseFairnessDrawOwnership(claimed.ownership, finalized ? 'finalize' : 'finalize-failed', {
        drawId,
        reservationId: claimed.reservationId,
        finalized,
      });
    }
  }

  /**
   * A terminal callback can arrive after another document has finalized the
   * same prepared draw. Re-check the durable history while holding the origin
   * lock before appending a non-reservation terminal event, rather than
   * trusting this document's possibly stale projection.
   */
  private async finalizeUnclaimedDraw(drawId: string, terminalEvent: FairnessReservationTerminalEvent): Promise<void> {
    const ownership = await this.acquireFairnessDrawOwnership('draw-finalize', { drawId });
    if (!ownership) throw new FairnessStateBusyError();
    try {
      this.recordDiagnostic('draw.finalize.start', { drawId });
      await this.refreshDurableHistoryIfStale();
      const draw = this.history.projection.draws.find((candidate) => candidate.id === drawId);
      if (!draw || draw.status !== 'prepared') return;
      await this.appendEventDirect(terminalEvent);
      this.recordDiagnostic('draw.finalize.ready', { drawId });
    } finally {
      await this.releaseFairnessDrawOwnership(ownership, 'finalize', { drawId });
    }
  }

  private async recordFailedDraw(
    drawId: string,
    reason: string,
    preparedEvent: FairnessDrawPreparedEvent | null = null
  ): Promise<void> {
    if (!this.available) return;
    await this.mutations.run(async () => {
      if (this.reservations.claimed.has(drawId)) {
        await this.finalizeClaimedReservation(drawId, {
          ...createBaseEvent('drawFailed', this.now, this.createId),
          drawId,
          reason,
        });
        return;
      }
      await this.recordStandaloneFailedDraw(drawId, reason, preparedEvent);
    });
  }

  /**
   * Failure reporting without an in-memory reservation must still re-check
   * the current durable projection under the origin lock. A peer may have
   * finalized the draw since this document last observed it as prepared.
   */
  private async recordStandaloneFailedDraw(
    drawId: string,
    reason: string,
    preparedEvent: FairnessDrawPreparedEvent | null
  ): Promise<void> {
    const ownership = await this.acquireFairnessDrawOwnership('draw-failure', { drawId });
    if (!ownership) throw new FairnessStateBusyError();
    try {
      await this.refreshDurableHistoryIfStale();
      let draw = this.history.projection.draws.find((candidate) => candidate.id === drawId);
      if (!draw && preparedEvent) {
        await this.appendEventDirect(preparedEvent);
        draw = this.history.projection.draws.find((candidate) => candidate.id === drawId);
      }
      if (draw && draw.status !== 'prepared') return;
      await this.appendEventDirect({ ...createBaseEvent('drawFailed', this.now, this.createId), drawId, reason });
    } finally {
      await this.releaseFairnessDrawOwnership(ownership, 'failure', { drawId });
    }
  }

  private assertCurrent(token: number): void {
    if (!this.isStartCurrent(token)) throw new FairnessCancelledError();
  }

  private applyAlreadyPersistedEvents(events: readonly FairnessEvent[], revision = 1): void {
    if (this.history.persisted(events, revision)) this.markDurableStateChanged();
  }

  private async appendPreparedEventIfCurrent(
    context: Pick<FairnessSearchContext, 'generation'>,
    token: number,
    event: FairnessDrawPreparedEvent
  ): Promise<void> {
    // Search runs outside the origin lock. Re-check both the durable history
    // and the search generation after acquiring it, immediately before the
    // prepared event is written, so a stale tab cannot publish a draw based on
    // an obsolete projection.
    await this.withDurableStateMutation('draw-prepared', async () => {
      this.search.assertCurrent(context.generation);
      this.assertCurrent(token);
      await this.appendEventDirect(event);
    });
  }

  private appendEventDirect(event: FairnessEvent): Promise<void> {
    return this.appendEventsDirect([event]);
  }

  private async appendEventsDirect(events: readonly FairnessEvent[]): Promise<void> {
    if (events.length === 0) return;
    if (!this.available) throw new Error(this.error ?? DEFAULT_RECENT_ERROR);
    try {
      await this.history.append(this.store, this.activeProfileId, events);
      this.markDurableStateChanged();
    } catch (error) {
      this.markUnavailable(error);
      throw error;
    }
  }

  private markUnavailable(error: unknown): void {
    this.available = false;
    this.enabled = false;
    this.error = getErrorMessage(error);
    writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'false');
  }
}

export { searchBudget };
