import {
  createFairnessExport,
  createFairnessId,
  createFairnessState,
  type FairnessDrawPreparedEvent,
  type FairnessExport,
  type FairnessMode,
  type FairnessProfile,
  type FairnessState,
  type FairnessStateReadOptions,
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
import { buildDrawDraft, type PreparedDrawDraft } from './fairness/draw';
import { DrawTransactions } from './fairness/drawTransactions';
import { DurableFairnessSession } from './fairness/durableSession';
import { expectedWinners } from './fairness/eligibility';
import {
  DEFAULT_RECENT_ERROR,
  FairnessCancelledError,
  FairnessStateBusyError,
  getErrorMessage,
  isFairnessInputError,
} from './fairness/errors';
import { createBaseEvent, preparedResult } from './fairness/events';
import { LocalRosterInputs } from './fairness/inputs';
import { isFairnessMode } from './fairness/profiles';
import type { DurableFairnessReservation } from './fairness/reservations';
import {
  type ParsedFairnessEntry,
  parseFairnessEntries,
  participantNameKey,
  RosterBindings,
  type SyncedEntry,
} from './fairness/roster';
import { SearchCache, type SearchCandidate } from './fairness/searchCache';
import { getSimulationParticipantSetup, MAX_MARBLES } from './utils/participants';
import type { Seed } from './utils/random';
import { readLocalStorage, writeLocalStorage } from './utils/storage';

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
const FAIRNESS_PRECOMPUTE_DEBOUNCE_MS = 150;

export { runHeadlessRace } from './fairness/executor';

export class FairnessCoordinator {
  private readonly session: DurableFairnessSession;
  private readonly search: SearchCache;
  private readonly draws: DrawTransactions;
  private inputError: string | null = null;
  private readonly now: () => number;
  private readonly createId: (prefix: string) => string;
  private readonly onDiagnostic: ((diagnostic: FairnessDiagnostic) => void) | null;
  private readonly inputs = new LocalRosterInputs();
  private readonly bindings = new RosterBindings();
  private enabled: boolean;
  private mode: FairnessMode;
  private operationToken = 0;
  private enableRequest = 0;

  constructor(options: FairnessCoordinatorOptions = {}) {
    this.search = new SearchCache(options, (phase, details) => this.recordDiagnostic(phase, details));
    this.now = options.now ?? (() => Date.now());
    this.createId = options.createId ?? createFairnessId;
    this.onDiagnostic = options.onDiagnostic ?? null;
    this.enabled = readLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY) === 'true';
    const savedMode = readLocalStorage(FAIRNESS_MODE_STORAGE_KEY);
    this.mode = isFairnessMode(savedMode) ? savedMode : 'simple';
    this.session = new DurableFairnessSession(options.store, this.now, this.createId, {
      diagnostic: (phase, details) => this.recordDiagnostic(phase, details),
      invalidate: (scope) => {
        this.search.invalidate();
        if (scope === 'reservations') return;
        this.bindings.reset();
        this.inputError = null;
        if (scope === 'profile') {
          this.operationToken++;
          this.inputs.changedProfile();
        }
      },
      mayPrecompute: () =>
        this.inputs.mayPrecompute(
          this.session.history.projection,
          this.session.history.manualRenames,
          this.enabled || this.session.history.events.length > 0
        ),
      unavailable: () => {
        this.inputs.cancel();
        this.enabled = false;
        writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'false');
      },
    });
    this.draws = new DrawTransactions(
      this.session,
      (context, token) => {
        this.search.assertContext(context);
        if (token !== undefined) this.assertCurrent(token);
      },
      () => this.invalidateSearchState()
    );
  }

  /** Stop speculative work immediately. Drain accepted writes before closing
   * IndexedDB. A ready draw survives teardown for the next document. */
  dispose(): Promise<void> {
    if (!this.session.closing) {
      this.operationToken++;
      this.inputs.cancel();
      this.search.dispose();
    }
    return this.session.close((id) => this.cancelDraw(id, 'Fairness coordinator was disposed'));
  }

  addStateChangeListener(listener: (change: FairnessStateChange) => void): () => void {
    return this.session.notifications.subscribe(listener);
  }

  getFairnessEnabled(): boolean {
    return this.enabled;
  }

  getMode(): FairnessMode {
    return this.mode;
  }

  getActiveProfileId(): string {
    return this.session.directory.activeId;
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
    if (this.session.closing || !this.enabled) return;
    this.search.executor.warmUp();
  }

  beginStart(): number {
    this.operationToken += 1;
    return this.operationToken;
  }

  isStartCurrent(token: number): boolean {
    return !this.session.closing && token === this.operationToken;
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
    if (this.session.closing || !this.enabled) return Promise.resolve(null);
    const snapshot = snapshotRequest(request);
    return this.search.schedule(delay, () => this.precompute(snapshot));
  }

  async precompute(request: FairnessStartRequest): Promise<FairnessPrecomputedPlan | null> {
    request = snapshotRequest(request);
    let generation = this.search.generation;
    this.search.assertCurrent(generation);
    this.recordDiagnostic('precompute.start', { generation });
    await this.session.ensureLoaded();
    await this.session.idle;
    this.search.assertCurrent(generation);
    const refreshed = await this.session.refresh();
    if (!refreshed) this.search.assertCurrent(generation);
    if (this.session.foreignActiveDraw || this.session.reservations.ownsDraw) {
      this.recordDiagnostic('precompute.blocked-active-draw', { generation: this.search.generation });
      return null;
    }
    generation = this.search.generation;
    this.search.assertCurrent(generation);
    const context = await this.createSearchContext(request, undefined, generation);
    // A context may finish building after another policy mutation invalidated
    // its generation. Never hand that stale context back to the UI, including
    // the strict-balance path where no headless search is awaited.
    this.search.assertContext(context);
    this.recordDiagnostic('precompute.context-ready', {
      generation,
      key: context.key,
      mustSearch: context.mustSearch,
      budget: context.budget,
    });
    const requestedSeed = getRequestedRoundSeed(request);
    const existingReservation = this.draws.find(context, requestedSeed, request.allowPersistedReservationSeed === true);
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
    this.search.assertContext(context);
    const reservation = await this.draws.reserve(context, candidate);
    this.search.assertContext(context);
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
    return this.draws.claim(cachedReservation, token, options.includeEvent !== false);
  }

  private invalidateSearchState(discardReservations = true): void {
    this.search.invalidate();
    this.session.reservations.clear(discardReservations);
  }

  setCurrentParticipantInputs(inputs: readonly string[], suppressSync = false, skipInvalidation = false): void {
    if (this.session.closing || !this.inputs.update(inputs, suppressSync) || suppressSync) return;
    if (!skipInvalidation) this.invalidateStart();
    if (this.enabled) this.syncInputEdit();
  }

  private syncInputEdit() {
    this.inputs.syncEdit(
      (snapshot) => this.syncCurrentParticipants(false, snapshot, undefined, true, this.search.generation),
      (error) => {
        if (isFairnessInputError(error)) this.inputError = getErrorMessage(error);
        else this.session.markUnavailable(error);
      }
    );
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.session.closing) return;
    // Even a disable that looks redundant supersedes an enable waiting on storage.
    const request = ++this.enableRequest;
    if (enabled === this.enabled && (!enabled || this.session.available)) return;
    const notificationSequence = this.session.notifications.revision;
    if (!enabled) {
      this.inputs.cancel();
      this.invalidateSearchState();
      this.enabled = false;
      writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'false');
      if (this.session.notifications.revision === notificationSequence) this.session.notify();
      return;
    }

    try {
      this.invalidateSearchState();
      await this.session.resume();
      if (request !== this.enableRequest || this.session.closing) return;
      this.inputError = null;
      this.enabled = true;
      // Persist the preference before participant synchronization can publish
      // a durable event, so every successful notification observes the final
      // enabled state.
      writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'true');
      const generation = this.search.generation;
      const snapshot = this.inputs.values;
      await this.syncCurrentParticipants(false, snapshot, undefined, true, generation);
      this.inputs.synced(snapshot);
      if (!this.enabled || this.session.closing) return;
      this.search.executor.warmUp();
      if (this.session.notifications.revision === notificationSequence) this.session.notify();
    } catch (error) {
      if (
        error instanceof FairnessStateBusyError &&
        this.enabled &&
        !this.session.closing &&
        request === this.enableRequest
      )
        this.syncInputEdit();
      if (
        error instanceof FairnessCancelledError ||
        this.session.closing ||
        (!this.enabled && request !== this.enableRequest)
      )
        return;
      if (isFairnessInputError(error)) {
        this.enabled = false;
        this.inputError = getErrorMessage(error);
        writeLocalStorage(FAIRNESS_ENABLED_STORAGE_KEY, 'false');
      } else {
        this.session.markUnavailable(error);
      }
      throw new Error(getErrorMessage(error));
    }
  }

  async setMode(mode: FairnessMode): Promise<void> {
    if (!isFairnessMode(mode)) throw new Error('Fairness mode is invalid');
    if (this.mode === mode) return;
    this.mode = mode;
    writeLocalStorage(FAIRNESS_MODE_STORAGE_KEY, mode);
    this.session.notify();
  }

  private invalidateForEdit(): void {
    // A rejected edit must not revoke the callback already attached to a
    // live race. Event-only stores revalidate policy again at settlement.
    if (this.session.hasLocalDraw) this.invalidatePrecompute();
    else this.invalidateStart();
  }

  async addParticipant(displayName: string): Promise<string> {
    const name = displayName.trim();
    if (!name || name.length > 512) throw new Error('Fairness participant name is invalid');
    await this.session.ensureLoaded();
    this.invalidateForEdit();
    let participantId = '';
    await this.session.mutate('participant-add', async () => {
      await this.ensureOperational();
      const nameKey = participantNameKey(name);
      if (
        this.session.history.projection.participants.some(
          (participant) =>
            participantNameKey(participant.displayName) === nameKey ||
            participantNameKey(this.session.history.manualRenames.get(participant.id) ?? '') === nameKey
        )
      ) {
        throw new Error('Fairness participant name is already in use');
      }
      await this.ensureEpoch();
      participantId = this.createId('participant');
      if (this.session.history.projection.participants.some((participant) => participant.id === participantId))
        throw new Error('Fairness participant ID is already in use');
      const base = createBaseEvent('participantDiscovered', this.now, this.createId);
      await this.session.append({
        ...base,
        participantId,
        displayName: name,
        active: true,
        excluded: false,
      });
    });
    return participantId;
  }

  async setParticipantActive(participantId: string, active: boolean): Promise<void> {
    await this.session.ensureLoaded();
    this.invalidateForEdit();
    await this.session.mutate('participant-active', async () => {
      await this.ensureOperational();
      const participant = this.session.history.projection.participants.find(
        (candidate) => candidate.id === participantId
      );
      if (!participant) throw new Error('Fairness participant was not found');
      if (participant.active === active) return;
      await this.ensureEpoch();
      const base = createBaseEvent('participantParticipationChanged', this.now, this.createId);
      await this.session.append({ ...base, participantId, active });
    });
  }

  async createProfile(name: string): Promise<FairnessProfile> {
    await this.session.ensureLoaded();
    return this.session.mutate('profile-create', async () => {
      const profile = await this.session.directory.create(name);
      this.session.changed();
      return profile;
    });
  }

  async renameProfile(profileId: string, name: string): Promise<void> {
    await this.session.ensureLoaded();
    return this.session.mutate('profile-rename', async () => {
      if (await this.session.directory.rename(profileId, name)) this.session.changed();
    });
  }

  async duplicateProfile(sourceProfileId: string, name: string): Promise<FairnessProfile> {
    await this.session.ensureLoaded();
    return this.session.mutate('profile-duplicate', async () => {
      const profile = await this.session.directory.duplicate(sourceProfileId, name);
      this.session.changed();
      return profile;
    });
  }

  selectProfile(profileId: string): Promise<void> {
    return this.session.selectProfile(profileId);
  }

  async getState(options?: FairnessStateReadOptions): Promise<FairnessState> {
    try {
      await this.session.readLatest();
    } catch (error) {
      this.session.markUnavailable(error);
    }
    return createFairnessState(this.session.history.projection, {
      deferDrawDetails: options?.deferDrawDetails,
      available: this.session.available,
      enabled: this.enabled && this.session.available,
      mode: this.mode,
      activeProfileId: this.session.directory.activeId,
      profiles: this.session.directory.profiles,
      error: this.session.error ?? this.inputError,
    });
  }

  async setParticipantExcluded(participantId: string, excluded: boolean): Promise<void> {
    this.invalidateForEdit();
    await this.session.mutate('participant-exclusion', async () => {
      let participant = this.session.history.projection.participants.find(
        (candidate) => candidate.id === participantId
      );
      if (participant?.excluded === excluded) return;
      await this.ensureOperational();
      participant = this.session.history.projection.participants.find((candidate) => candidate.id === participantId);
      if (!participant) throw new Error('Fairness participant was not found');
      if (participant.excluded === excluded) return;
      await this.ensureEpoch();
      const base = createBaseEvent('participantExclusionChanged', this.now, this.createId);
      await this.session.append({ ...base, participantId, excluded });
    });
  }

  async renameParticipant(participantId: string, displayName: string): Promise<void> {
    const trimmedName = displayName.trim();
    if (!trimmedName || trimmedName.length > 512) throw new Error('Fairness participant name is invalid');
    this.invalidateForEdit();
    await this.session.mutate('participant-rename', async () => {
      let participant = this.session.history.projection.participants.find(
        (candidate) => candidate.id === participantId
      );
      if (participant?.displayName === trimmedName) return;
      await this.ensureOperational();
      participant = this.session.history.projection.participants.find((candidate) => candidate.id === participantId);
      if (!participant) throw new Error('Fairness participant was not found');
      if (participant.displayName === trimmedName) return;
      if (
        this.session.history.projection.participants.some(
          (candidate) =>
            candidate.id !== participantId &&
            (participantNameKey(candidate.displayName) === participantNameKey(trimmedName) ||
              participantNameKey(this.session.history.manualRenames.get(candidate.id) ?? '') ===
                participantNameKey(trimmedName))
        )
      ) {
        throw new Error('Fairness participant name is already in use');
      }
      await this.ensureEpoch();
      const rawInput = this.bindings.memberName(participantId);
      const base = createBaseEvent('participantRenamed', this.now, this.createId);
      await this.session.append({
        ...base,
        participantId,
        displayName: trimmedName,
        ...(rawInput ? { rawInput } : {}),
      });
    });
  }

  async startNewEpoch(): Promise<void> {
    this.invalidateForEdit();
    await this.session.mutate('epoch-start', async () => {
      await this.ensureOperational();
      await this.syncCurrentParticipants(
        false,
        this.inputs.values,
        undefined,
        this.enabled || this.session.history.events.length > 0,
        undefined,
        true
      );
      const base = createBaseEvent('epochStarted', this.now, this.createId);
      await this.session.append({ ...base, epochId: this.createId('epoch') });
    });
  }

  async voidDraw(drawId: string): Promise<void> {
    await this.session.ensureLoaded();
    this.invalidateForEdit();
    await this.session.mutate('draw-void', async () => {
      await this.ensureOperational();
      const current = this.session.history.draw(drawId);
      if (!current) throw new Error('Fairness draw was not found');
      if (current.status === 'voided') return;
      if (current.status !== 'confirmed') throw new Error('Only a confirmed fairness draw can be voided');
      const base = createBaseEvent('drawVoided', this.now, this.createId);
      await this.session.append({ ...base, drawId, reason: 'Voided by user' });
    });
  }

  async exportData(): Promise<FairnessExport> {
    await this.session.readLatest();
    const profile = this.session.directory.active;
    return createFairnessExport(
      this.session.history.events,
      this.mode,
      profile ? { name: profile.name, createdAt: profile.createdAt, updatedAt: profile.updatedAt } : undefined
    );
  }

  async importData(value: unknown): Promise<void> {
    this.invalidateForEdit();
    const data = validateFairnessExport(typeof value === 'string' ? this.parseJson(value) : value);
    await this.session.ensureLoaded();
    if (!this.session.available) throw new Error(this.session.error ?? this.inputError ?? DEFAULT_RECENT_ERROR);

    const profile = await this.session.mutate('fairness-import', async () => {
      this.session.assertProfileReplaceable();
      const importedProfile = await this.session.directory.importData(data);
      this.session.changed();
      this.mode = data.mode;
      writeLocalStorage(FAIRNESS_MODE_STORAGE_KEY, this.mode);
      return importedProfile;
    });
    await this.selectProfile(profile.id);
  }

  async clearData(): Promise<void> {
    this.inputs.cancel();
    this.invalidateForEdit();
    await this.session.clear();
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
        return this.draws.claim(cachedReservation, token, includeEvent);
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
    await this.session.ensureLoaded();
    await this.session.idle;
    await this.session.refresh();
    if (this.session.foreignActiveDraw) throw new FairnessStateBusyError();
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
      const durableReservation = this.draws.find(context, seed, request.allowPersistedReservationSeed === true);
      if (durableReservation) {
        return this.draws.claim({ context, reservation: durableReservation }, token, includeEvent);
      }

      this.assertCurrent(token);
      const candidate = await this.prepareCandidate(context, seed);
      this.assertCurrent(token);
      this.search.assertContext(context);
      this.search.consume(context);
      seed = candidate.seed;
      const reservation = await this.draws.reserve(context, candidate);
      if (reservation) return this.draws.claim({ context, reservation }, token, includeEvent);
      const event = this.draws.materialize(getDrawId(), candidate.draft);
      preparedEvent = event;
      await this.draws.appendStrict(context, token, event, candidate.winnerMarbleIds[context.request.winnerRange.end]);
      return preparedResult(
        event,
        {
          ...expectedWinners(context, candidate),
          operationToken: token,
          key: context.key,
          generation: context.generation,
        },
        includeEvent
      );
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
      await this.draws.recordFailure(getDrawId(), getErrorMessage(error), preparedEvent).catch(() => undefined);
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
    // Crossing the finish line precedes any goal handler, reset, or next
    // start. Snapshot only the reported result here. The transaction still
    // checks durable identity, ownership and the internally verified marble.
    return this.draws.confirm({
      drawId,
      validAtFinish: token === null || this.isStartCurrent(token),
      winnerMarbleIds: winnerMarbleIds.slice(),
      expectedWinnerParticipantIds: expectedWinnerParticipantIds?.slice() ?? null,
      expectedWinnerMarbleIds: expectedWinnerMarbleIds?.slice() ?? null,
      expectedWinnerEntryIds: expectedWinnerEntryIds?.slice() ?? null,
    });
  }

  cancelDraw(drawId: string, reason = 'Fairness draw was cancelled'): Promise<void> {
    return this.draws.cancel(drawId, reason);
  }

  /**
   * Record an ordinary draw without applying the strict policy. This is kept
   * off the start path's critical section so fairness storage failures cannot
   * prevent the legacy roulette from starting.
   */
  async prepareUnconstrainedDraw(
    request: FairnessStartRequest,
    options: FairnessPrepareDrawOptions = {}
  ): Promise<FairnessPreparedDraw | null> {
    request = snapshotRequest(request);
    await this.session.ensureLoaded();
    if (!this.session.available) return null;
    // Keep participant synchronization and the ordinary prepared event in a
    // single origin-serialized operation. Otherwise another tab could append
    // a policy event between the snapshot and this draw's durable record.
    return this.session.mutate('unconstrained-draw', async () => {
      const syncedInputs = await this.syncCurrentParticipants(
        true,
        request.participantInputs,
        undefined,
        this.enabled || this.session.history.events.length > 0,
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
      await this.session.append(preparedEvent);
      this.session.history.bindWinner(preparedEvent.drawId, undefined);
      return preparedResult(
        preparedEvent,
        {
          key: '',
          generation: this.search.generation,
          expectedWinnerEntryIds: null,
          expectedWinnerParticipantIds: null,
          expectedWinnerMarbleIds: null,
          operationToken: 0,
        },
        options.includeEvent !== false
      );
    });
  }

  private parseJson(value: string): unknown {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw new Error('Fairness import is not valid JSON');
    }
  }

  private async ensureOperational(): Promise<void> {
    await this.session.ensureLoaded();
    if (this.session.closing) throw new FairnessCancelledError();
    if (!this.session.available || !this.enabled)
      throw new Error(this.session.error ?? this.inputError ?? 'Fairness is not enabled');
  }

  private async ensureEpoch(): Promise<void> {
    if (this.session.history.projection.currentEpochId) return;
    const base = createBaseEvent('epochStarted', this.now, this.createId);
    await this.session.append({ ...base, epochId: this.createId('epoch') });
  }

  private async syncCurrentParticipants(
    force = false,
    inputs: readonly string[] = this.inputs.values,
    token?: number,
    parseGroups = this.enabled || this.session.history.events.length > 0,
    generation?: number,
    durableStateOwned = false
  ): Promise<SyncedEntry[]> {
    if (!force && !this.enabled) return [];
    await this.session.ensureLoaded();
    if (!this.session.available) throw new Error(this.session.error ?? this.inputError ?? DEFAULT_RECENT_ERROR);
    if (generation !== undefined) this.search.assertCurrent(generation);
    const rows = parseFairnessEntries(inputs, parseGroups);

    const operation = async () => {
      if (generation !== undefined) this.search.assertCurrent(generation);
      if (token !== undefined) this.assertCurrent(token);
      if (!force && !this.enabled) return [];
      await this.ensureEpoch();
      const syncedInputs = await this.syncCurrentParticipantsNow(rows, token, generation);
      this.inputError = null;
      if (generation !== undefined) this.search.assertCurrent(generation);
      if (token !== undefined) this.assertCurrent(token);
      return syncedInputs;
    };
    return durableStateOwned ? operation() : this.session.mutate('participant-sync', operation);
  }

  private async syncCurrentParticipantsNow(
    rows: readonly ParsedFairnessEntry[],
    token?: number,
    generation?: number
  ): Promise<SyncedEntry[]> {
    const plan = this.bindings.plan(
      rows,
      this.session.history.projection,
      this.session.history.manualRenames,
      this.now,
      this.createId
    );
    if (generation !== undefined) this.search.assertCurrent(generation);
    if (token !== undefined) this.assertCurrent(token);
    await this.session.appendAll(plan.changes);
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
    this.inputs.synced(request.participantInputs);
    this.search.assertCurrent(generation);
    if (token !== undefined) this.assertCurrent(token);

    const context = buildSearchContext(
      request,
      syncedInputs,
      this.session.history.projection,
      this.session.directory.activeId,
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
      this.session.history.projection,
      this.createId
    );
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
    return this.draws.materialize(
      drawId,
      this.createPreparedDrawDraft(request, seed, syncedInputs, totalCount, fairnessEnabledAtDraw)
    );
  }

  private findCachedPreparedReservation(
    request: FairnessStartRequest,
    token: number
  ): { context: FairnessSearchContext; reservation: DurableFairnessReservation } | null {
    if (this.session.closing || !this.session.loaded || !this.session.available || !this.enabled) return null;
    const context = this.search.lookup(request);
    if (!context) return null;
    this.assertCurrent(token);
    const reservation = this.draws.find(
      context,
      getRequestedRoundSeed(request),
      request.allowPersistedReservationSeed === true
    );
    return reservation ? { context, reservation } : null;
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

  private assertCurrent(token: number): void {
    if (!this.isStartCurrent(token)) throw new FairnessCancelledError();
  }
}

export { searchBudget };
