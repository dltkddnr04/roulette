import type { StageDef } from './data/maps';
import {
  createMarblePreviewStates,
  type RaceRenderState,
  RaceSimulation,
  type SimulationStepCallbacks,
} from './raceSimulation';
import { CURRENT_SIMULATION_RULESET, type SimulationRuleset } from './simulationRules';
import type { MarblePresentationState, MarbleRenderState } from './types/MarbleRenderState.type';
import { getMarbleSpawnLayout, type MarbleSpawnLayout } from './utils/marbleSpawn';
import { getSimulationParticipantSetup, MAX_MARBLES } from './utils/participants';
import { createRandomSeed, type Seed } from './utils/random';

export type RoundState = 'initializing' | 'ready' | 'running' | 'finished';

export type RoundStepCallbacks = Omit<SimulationStepCallbacks, 'onFinish'> & {
  onFinish: (marble: MarblePresentationState, isWinningRank: boolean) => void;
};

export type RoundFinish = {
  result: readonly MarblePresentationState[];
  early: boolean;
  earlyWinning: boolean;
};

export { MAX_MARBLES };
export const MARBLE_CLEANUP_BATCH_SIZE = 64;
export const STAGE_PREPARATION_BATCH_SIZE = 32;

function clipWinnerRange(start: number, end: number, marbleCount: number): { start: number; end: number } {
  const last = Math.max(0, marbleCount - 1);
  const clippedStart = Math.min(Math.max(0, start), last);
  return { start: clippedStart, end: Math.min(Math.max(clippedStart, end), last) };
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

type AuthoritativeStandby = Readonly<{
  simulation: RaceSimulation;
  seed: Seed;
  stage: StageDef;
  participantInputs: readonly string[];
  skillsEnabled: boolean;
  layout: MarbleSpawnLayout;
  count: number;
}>;

type DeferredSimulationCleanup = {
  simulation: RaceSimulation;
  disposeAfterClear: boolean;
};

export class RoundSession {
  private simulation: RaceSimulation;
  private disposed = false;
  private readonly preparingSimulations = new Set<RaceSimulation>();
  private simulationActive = false;
  private state: RoundState = 'initializing';
  private stage: StageDef | null = null;
  private participantInputs: string[] = [];
  private seed: Seed;
  private winners: MarblePresentationState[] = [];
  private winnerSnapshot: readonly MarblePresentationState[] | null = null;
  private result: readonly MarblePresentationState[] | null = null;
  private resultFinalized = false;
  private winnerRange = { start: 0, end: 0 };
  private roundId = 0;
  private activeRuleset: SimulationRuleset = CURRENT_SIMULATION_RULESET;
  private configuredCount = 0;
  private previewMarbles: MarbleRenderState[] = [];
  private reservedNextRoundSeed: Seed | null = null;
  private authoritativeStandby: AuthoritativeStandby | null = null;
  private standbyRequestId = 0;
  private standbyPromise: Promise<MarbleSpawnLayout | null> | null = null;
  private standbyPromiseSpec: {
    seed: Seed;
    stage: StageDef;
    skillsEnabled: boolean;
    participantInputs: readonly string[];
  } | null = null;
  private deferredCleanup: DeferredSimulationCleanup[] = [];
  private deferredCleanupCancel: (() => void) | null = null;

  constructor(simulation = new RaceSimulation()) {
    this.simulation = simulation;
    this.seed = simulation.getSeed();
  }

  get roundState(): RoundState {
    return this.state;
  }

  // A prepared world can still be marked ready. Only the synthetic layout
  // remains unchanged across frames and can be used as a scene cache key.
  get usesPreviewMarbles(): boolean {
    return this.state === 'ready' && (this.previewMarbles.length > 0 || this.configuredCount === 0);
  }

  get isInitialized(): boolean {
    return this.state !== 'initializing';
  }

  get currentStage(): StageDef | null {
    return this.stage;
  }

  get ruleset(): SimulationRuleset {
    return this.state === 'running' || this.state === 'finished' ? this.activeRuleset : CURRENT_SIMULATION_RULESET;
  }

  get generation(): number {
    return this.roundId;
  }

  getSeed(): Seed {
    return this.seed;
  }

  /**
   * Return the physical seed reserved for the next logical round without
   * changing the seed of the completed/current round. Random mode reserves a
   * fresh seed only after a round has finished; a ready preview reuses its
   * already visible seed until the user explicitly shuffles again.
   */
  getNextRoundSeed(): Seed {
    if (this.getSeedMode() === 'explicit') return this.seed;
    if (this.reservedNextRoundSeed !== null) return this.reservedNextRoundSeed;
    this.reservedNextRoundSeed = this.state === 'finished' ? createRandomSeed() : this.seed;
    return this.reservedNextRoundSeed;
  }

  getSeedMode(): 'random' | 'explicit' {
    return this.simulation.getSeedMode();
  }

  async init(): Promise<void> {
    if (this.disposed) return;
    await this.simulation.init();
    // Initialization may have completed after the owner was disposed.
    if (this.disposed) this.simulation.dispose();
  }

  markReady(): void {
    if (this.disposed) return;
    this.state = 'ready';
  }

  loadStage(stage: StageDef): void {
    if (this.disposed) return;
    this.discardAuthoritativeStandby();
    if (this.hasDeferredCleanup(this.simulation) || this.simulation.getCount() > 0) this.clearCurrentMarbles();
    this.stage = stage;
    this.simulation.loadStage(stage);
    this.simulationActive = false;
    // loadStage() replaces the Box2D world, so any cleanup record for that
    // same simulation has already lost ownership of its old bodies. Do not
    // leave a stale record that would block the new world's stepping.
    this.forgetDeferredCleanup(this.simulation);
  }

  setSeed(seed: Seed): void {
    if (this.disposed) return;
    this.discardAuthoritativeStandby();
    this.reservedNextRoundSeed = null;
    this.seed = seed;
    this.simulation.setSeed(seed);
    if (this.state === 'ready' && this.stage) this.rebuildPreview(false);
  }

  setRandomSeedMode(): void {
    if (this.disposed) return;
    this.discardAuthoritativeStandby();
    this.reservedNextRoundSeed = null;
    this.simulation.setRandomSeedMode();
  }

  getParticipantInputs(): readonly string[] {
    return this.participantInputs.slice();
  }

  setSkillsEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    if (this.simulation.getSkillsEnabled() === enabled) return false;
    this.discardAuthoritativeStandby();
    this.simulation.setSkillsEnabled(enabled);
    return true;
  }

  getSkillsEnabled(): boolean {
    return this.simulation.getSkillsEnabled();
  }

  setWinnerRange(start: number, end: number): boolean {
    if (this.disposed) return false;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
    const nextRange = clipWinnerRange(start, end, this.getCount());
    if (nextRange.start === this.winnerRange.start && nextRange.end === this.winnerRange.end) return false;
    this.winnerRange = nextRange;
    return true;
  }

  getWinnerRange(): { start: number; end: number } {
    return { ...this.winnerRange };
  }

  isWinningRank(rank: number): boolean {
    return rank >= this.winnerRange.start && rank <= this.winnerRange.end;
  }

  getWinners(): readonly MarblePresentationState[] {
    return (this.winnerSnapshot ??= Object.freeze(this.winners.slice()));
  }

  get winnerCount(): number {
    return this.winners.length;
  }

  getResult(): readonly MarblePresentationState[] | null {
    // The renderer uses identity to keep a dismissed multi-winner popup
    // closed until the next result. Freeze the snapshot once at the finish.
    return this.result;
  }

  getTargetIndex(): number {
    return this.winnerRange.end - this.winners.length;
  }

  setParticipants(names: string[]): MarbleSpawnLayout | null {
    if (!this.isInitialized) return null;

    if (!sameStrings(this.participantInputs, names)) this.discardAuthoritativeStandby();
    this.participantInputs = names.slice();
    return this.state === 'ready' || this.state === 'finished' ? this.rebuildPreview(true) : this.rebuildParticipants();
  }

  rebuildMarblesForCurrentParticipants(): MarbleSpawnLayout | null {
    if (!this.isInitialized || this.state !== 'ready') return null;
    return this.rebuildPreview(true);
  }

  /**
   * Recreate the complete authoritative round state from the stage's initial
   * physics state. Fairness predictions start from this same state.
   */
  rebuildAuthoritativeRoundForCurrentParticipants(): MarbleSpawnLayout | null {
    if (!this.isInitialized || (this.state !== 'ready' && this.state !== 'finished')) return null;
    return this.rebuildParticipants();
  }

  /**
   * Prepare a canonical t=0 race away from the Start click. The standby owns
   * its own physics world, so the moving ready-screen preview can continue
   * independently until the prepared round is adopted.
   */
  prepareAuthoritativeStandby(seed: Seed): Promise<MarbleSpawnLayout | null> {
    if (!this.isInitialized || (this.state !== 'ready' && this.state !== 'finished') || !this.stage) {
      return Promise.resolve(null);
    }

    const setup = getSimulationParticipantSetup(this.participantInputs);
    if (!setup || setup.totalCount <= 0 || setup.totalCount > MAX_MARBLES) return Promise.resolve(null);
    const stage = this.stage;
    const skillsEnabled = this.getSkillsEnabled();
    const pending = this.standbyPromiseSpec;
    if (
      this.standbyPromise &&
      pending &&
      pending.seed === seed &&
      pending.stage === stage &&
      pending.skillsEnabled === skillsEnabled &&
      sameStrings(pending.participantInputs, this.participantInputs)
    ) {
      return this.standbyPromise;
    }
    const current = this.authoritativeStandby;
    if (
      current &&
      current.seed === seed &&
      current.stage === stage &&
      current.skillsEnabled === skillsEnabled &&
      sameStrings(current.participantInputs, this.participantInputs)
    ) {
      return Promise.resolve(current.layout);
    }
    if (current) {
      this.authoritativeStandby = null;
      this.retireSimulation(current.simulation);
    }

    const requestId = ++this.standbyRequestId;
    const simulation = new RaceSimulation(undefined, seed);
    this.preparingSimulations.add(simulation);
    const spawnLayout = getMarbleSpawnLayout(setup.totalCount, stage.spawn);
    const promise = (async () => {
      try {
        await simulation.init();
        if (requestId !== this.standbyRequestId) {
          simulation.dispose();
          return null;
        }
        const stageComplete = await simulation.loadStageChunked(
          stage,
          STAGE_PREPARATION_BATCH_SIZE,
          () => requestId === this.standbyRequestId && this.state !== 'running'
        );
        if (!stageComplete) {
          simulation.dispose();
          return null;
        }
        simulation.setSkillsEnabled(skillsEnabled);
        // Keep stage/entity preparation and marble-body creation in separate
        // host tasks. A stale standby can then be retired before any marble
        // bodies are created, and a large standby build does not monopolize
        // the task that loaded the map.
        await yieldToHost();
        if (requestId !== this.standbyRequestId || (this.state !== 'ready' && this.state !== 'finished')) {
          simulation.dispose();
          return null;
        }
        const complete = await simulation.replaceMarblesChunked(
          setup.participants,
          setup.totalCount,
          spawnLayout.positions,
          seed,
          false,
          64,
          () => requestId === this.standbyRequestId && this.state !== 'running'
        );
        if (!complete) {
          simulation.dispose();
          return null;
        }
        if (requestId !== this.standbyRequestId || (this.state !== 'ready' && this.state !== 'finished')) {
          simulation.dispose();
          return null;
        }
        this.authoritativeStandby = {
          simulation,
          seed,
          stage,
          participantInputs: this.participantInputs.slice(),
          skillsEnabled,
          layout: spawnLayout,
          count: setup.totalCount,
        };
        return spawnLayout;
      } catch {
        simulation.dispose();
        return null;
      } finally {
        this.preparingSimulations.delete(simulation);
      }
    })();
    let trackedPromise!: Promise<MarbleSpawnLayout | null>;
    trackedPromise = promise.then(
      (layout) => {
        if (this.standbyPromise === trackedPromise) {
          this.standbyPromise = null;
          this.standbyPromiseSpec = null;
        }
        return layout;
      },
      (error) => {
        if (this.standbyPromise === trackedPromise) {
          this.standbyPromise = null;
          this.standbyPromiseSpec = null;
        }
        throw error;
      }
    );
    this.standbyPromise = trackedPromise;
    this.standbyPromiseSpec = {
      seed,
      stage,
      skillsEnabled,
      participantInputs: this.participantInputs.slice(),
    };
    return trackedPromise;
  }

  /** Adopt a previously prepared canonical round without rebuilding bodies. */
  adoptPreparedAuthoritativeRound(seed: Seed): MarbleSpawnLayout | null {
    const standby = this.authoritativeStandby;
    if (
      !standby ||
      standby.seed !== seed ||
      standby.stage !== this.stage ||
      standby.skillsEnabled !== this.getSkillsEnabled() ||
      !sameStrings(standby.participantInputs, this.participantInputs) ||
      (this.state !== 'ready' && this.state !== 'finished')
    ) {
      return null;
    }

    const previousSimulation = this.simulation;
    this.simulation = standby.simulation;
    this.authoritativeStandby = null;
    this.standbyRequestId++;
    this.reservedNextRoundSeed = null;
    this.previewMarbles = [];
    this.clearResults();
    this.configuredCount = standby.count;
    this.seed = seed;
    this.state = 'ready';
    this.simulationActive = false;
    this.retireSimulation(previousSimulation);
    return standby.layout;
  }

  discardAuthoritativeStandby(): void {
    this.standbyRequestId++;
    this.standbyPromise = null;
    this.standbyPromiseSpec = null;
    const standby = this.authoritativeStandby;
    this.authoritativeStandby = null;
    if (standby) this.retireSimulation(standby.simulation);
  }

  /** Retire every world owned by this session, including in-flight preparation. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.standbyRequestId++;
    this.standbyPromise = null;
    this.standbyPromiseSpec = null;
    this.cancelDeferredCleanupSchedule();
    const simulations = new Set<RaceSimulation>([this.simulation, ...this.preparingSimulations]);
    if (this.authoritativeStandby) simulations.add(this.authoritativeStandby.simulation);
    for (const cleanup of this.deferredCleanup) simulations.add(cleanup.simulation);
    for (const simulation of simulations) simulation.dispose();
    this.preparingSimulations.clear();
    this.deferredCleanup = [];
    this.authoritativeStandby = null;
    this.stage = null;
    this.participantInputs = [];
    this.previewMarbles = [];
    this.configuredCount = 0;
    this.reservedNextRoundSeed = null;
    this.simulationActive = false;
    this.clearResults();
    this.invalidateRound();
    this.state = 'initializing';
  }

  setMap(stage: StageDef): MarbleSpawnLayout | null {
    if (!this.isInitialized) return null;

    const isPreviewState = this.state === 'ready' || this.state === 'finished';
    this.discardAuthoritativeStandby();
    this.stage = stage;
    if (isPreviewState) {
      // A map change still needs a full stage/world reset, but a ready-screen
      // preview must not leave authoritative marble bodies behind. The next
      // Start will create those bodies from this canonical stage as needed.
      this.clearCurrentMarbles();
      this.simulation.loadStage(stage);
      this.forgetDeferredCleanup(this.simulation);
      return this.rebuildPreview(true);
    }
    return this.rebuildParticipants();
  }

  reset(): void {
    if (!this.isInitialized) return;

    this.discardAuthoritativeStandby();
    this.clearCurrentMarbles();
    this.reservedNextRoundSeed = null;
    this.simulation.resetTiming();
    this.invalidateRound();
    this.previewMarbles = [];
    this.configuredCount = 0;
    this.clearResults();
    this.state = 'ready';
    this.simulationActive = false;
    if (this.stage) {
      this.simulation.loadStage(this.stage);
      this.forgetDeferredCleanup(this.simulation);
    }
  }

  clearMarbles(): void {
    if (!this.isInitialized) return;

    this.discardAuthoritativeStandby();
    this.clearCurrentMarbles();
    this.reservedNextRoundSeed = null;
    this.invalidateRound();
    this.previewMarbles = [];
    this.configuredCount = 0;
    this.clearResults();
    this.state = 'ready';
    this.simulationActive = false;
  }

  prepareStart(ruleset: SimulationRuleset = CURRENT_SIMULATION_RULESET): number | null {
    if (this.state === 'finished') {
      if (!this.rebuildParticipants()) return null;
    }
    if (this.state !== 'ready' || this.configuredCount === 0) return null;
    // Ready-state marbles are normally synthetic preview state. A finished
    // round can still have its old bodies waiting for deferred cleanup, so a
    // direct (non-Fairness) Start must never activate those old bodies.
    if (this.previewMarbles.length > 0 || this.simulation.getCount() === 0) {
      if (!this.rebuildParticipants()) return null;
    }
    if (this.simulation.getCount() === 0) return null;

    this.reservedNextRoundSeed = null;
    this.simulation.resetPhysicsTick();
    this.simulation.resetInterpolationSnapshots();
    this.activeRuleset = ruleset;
    this.state = 'running';
    this.simulationActive = false;
    this.roundId++;
    this.winnerRange = clipWinnerRange(this.winnerRange.start, this.winnerRange.end, this.simulation.getCount());
    return this.roundId;
  }

  /**
   * Return a prepared (but not activated) round to the ready state. Shared
   * rooms use this when the control-plane schedule is rejected or cancelled
   * before the local physics world starts moving.
   */
  cancelPreparedStart(generation: number): boolean {
    if (this.state !== 'running' || this.roundId !== generation) return false;
    this.clearCurrentMarbles();
    this.previewMarbles = [];
    this.clearResults();
    this.invalidateRound();
    this.state = 'ready';
    this.simulationActive = false;
    return this.rebuildPreview(false) !== null;
  }

  activate(generation: number): boolean {
    if (this.state !== 'running' || this.roundId !== generation) return false;

    this.simulation.start(this.activeRuleset);
    this.simulationActive = true;
    return true;
  }

  isRunning(generation: number): boolean {
    return this.state === 'running' && this.roundId === generation;
  }

  // The remaining marbles keep moving after the result is shown.
  get hasLiveRace(): boolean {
    return this.state === 'running' || (this.state === 'finished' && this.resultFinalized);
  }

  prepareNextStep(generation: number): void {
    if (this.roundId !== generation || !this.simulationActive || !this.hasLiveRace) return;
    if (!this.hasDeferredCleanup(this.simulation)) this.simulation.prepareNextStep();
  }

  advance(frameDelta: number, speed: number, fastForwardSpeed: number, callbacks: RoundStepCallbacks): number {
    if (
      this.state === 'initializing' ||
      (this.state === 'running' && !this.simulationActive) ||
      this.hasDeferredCleanup(this.simulation)
    )
      return 0;
    return this.simulation.advance(frameDelta, speed, fastForwardSpeed, this.toSimulationCallbacks(callbacks));
  }

  advanceExactSteps(stepCount: number, callbacks: RoundStepCallbacks): number {
    if (
      this.state === 'initializing' ||
      (this.state === 'running' && !this.simulationActive) ||
      this.hasDeferredCleanup(this.simulation)
    )
      return 0;
    return this.simulation.advanceExactSteps(stepCount, this.toSimulationCallbacks(callbacks));
  }

  advanceCatchUp(
    frameDelta: number,
    speed: number,
    fastForwardSpeed: number,
    callbacks: RoundStepCallbacks,
    stepLimit?: number
  ): number {
    if (
      this.state === 'initializing' ||
      (this.state === 'running' && !this.simulationActive) ||
      this.hasDeferredCleanup(this.simulation)
    )
      return 0;
    return this.simulation.advanceCatchUp(
      frameDelta,
      speed,
      fastForwardSpeed,
      this.toSimulationCallbacks(callbacks),
      stepLimit
    );
  }

  hasPendingPhysicsSteps(): boolean {
    return this.simulation.hasPendingPhysicsSteps();
  }

  getPhysicsTick(): number {
    return this.simulation.getPhysicsTick();
  }

  private toSimulationCallbacks(callbacks: RoundStepCallbacks): SimulationStepCallbacks {
    return {
      onImpact: callbacks.onImpact,
      onFinish: (marble) => {
        this.winners.push(marble);
        this.winnerSnapshot = null;
        callbacks.onFinish(marble, this.isWinningRank(this.winners.length - 1));
      },
      afterStep: callbacks.afterStep,
      onStepComplete: callbacks.onStepComplete,
      captureRenderState: callbacks.captureRenderState,
      // A finalized result changes presentation state, not whether the
      // current visible world is still live. Ready previews retain their
      // historical one-step-per-frame behavior; running and result-finalized
      // rounds may consume the whole physics budget.
      shouldContinue: () => this.hasLiveRace,
    };
  }

  checkFinish(): RoundFinish | null {
    if (this.state !== 'running') return null;

    const { start, end } = this.winnerRange;
    const early = this.winners.length > 0 && this.simulation.getCount() === 1;
    const lastMarble = early ? this.simulation.getActiveMarblePresentationAt(0) : undefined;
    const ranked = early && lastMarble ? [...this.winners, lastMarble] : this.winners;
    if (ranked.length <= end) return null;

    const earlyWinning = early && this.isWinningRank(this.winners.length);
    this.result = Object.freeze(ranked.slice(start, end + 1).map((marble) => Object.freeze(marble)));
    this.resultFinalized = true;
    this.state = 'finished';
    // Result finalization is a presentation milestone, not the end of the
    // visible race. Keep the current world alive until the next user action
    // actually retires it.
    this.previewMarbles = [];
    return {
      result: this.result,
      early,
      earlyWinning,
    };
  }

  getCount(): number {
    return this.state === 'running' ? this.simulation.getCount() : this.configuredCount;
  }

  getActiveMarblePresentationAt(index: number): MarblePresentationState | undefined {
    return this.simulation.getActiveMarblePresentationAt(index);
  }

  getRenderStates(alpha: number, borrow = false): RaceRenderState {
    if (this.usesPreviewMarbles) {
      return { entities: this.simulation.getEntityRenderStates(alpha, borrow), marbles: this.previewMarbles };
    }
    return this.simulation.getRenderStates(alpha, borrow);
  }

  resetTiming(): void {
    this.simulation.resetTiming();
  }

  resetInterpolationSnapshots(): void {
    // A tab may resume between cleanup batches, with some bodies already gone.
    if (!this.hasDeferredCleanup(this.simulation)) this.simulation.resetInterpolationSnapshots();
  }

  private rebuildParticipants(): MarbleSpawnLayout | null {
    const randomMode = this.simulation.getSeedMode() === 'random';
    const reservedSeed = this.reservedNextRoundSeed;
    this.reset();
    if (!this.stage) return null;

    const setup = getSimulationParticipantSetup(this.participantInputs);
    if (!setup || setup.totalCount > MAX_MARBLES) {
      this.configuredCount = 0;
      this.previewMarbles = [];
      return null;
    }

    const spawnLayout = getMarbleSpawnLayout(setup.totalCount, this.stage.spawn);
    this.configuredCount = setup.totalCount;
    this.seed = randomMode && reservedSeed !== null ? reservedSeed : this.simulation.prepareSeedForRebuild();
    this.reservedNextRoundSeed = null;
    this.simulation.replaceMarbles(setup.participants, setup.totalCount, spawnLayout.positions, this.seed, false);
    this.previewMarbles = [];
    this.seed = this.simulation.getSeed();
    return spawnLayout;
  }

  private rebuildPreview(chooseNewSeed: boolean): MarbleSpawnLayout | null {
    if (!this.stage) return null;

    // The normal ready path already has no authoritative bodies. If a finish
    // cleanup is pending, leave those bodies owned by the deferred cleanup so
    // Shuffle itself never pays their DestroyBody cost.
    if (chooseNewSeed) this.discardAuthoritativeStandby();
    // Leaving a live result for a new preview must not pay the synchronous
    // DestroyBody cost. Keep ownership with the current simulation until its
    // deferred, chunked cleanup finishes; it remains the stage preview world
    // after the marble bodies are gone.
    if (this.simulation.getCount() > 0 && !this.hasDeferredCleanup(this.simulation)) {
      this.deferMarbleCleanup();
    }
    this.simulation.resetTiming();
    this.invalidateRound();
    this.clearResults();
    this.state = 'ready';
    this.simulationActive = false;
    const setup = getSimulationParticipantSetup(this.participantInputs);
    if (!setup || setup.totalCount > MAX_MARBLES) {
      this.reservedNextRoundSeed = null;
      this.configuredCount = 0;
      this.previewMarbles = [];
      return null;
    }

    this.configuredCount = setup.totalCount;
    if (chooseNewSeed) {
      this.seed = this.simulation.prepareSeedForRebuild();
      if (this.simulation.getSeedMode() === 'random') this.reservedNextRoundSeed = this.seed;
    }
    const spawnLayout = getMarbleSpawnLayout(setup.totalCount, this.stage.spawn);
    this.previewMarbles = createMarblePreviewStates(
      setup.participants,
      setup.totalCount,
      spawnLayout.positions,
      this.seed
    );
    return spawnLayout;
  }

  private invalidateRound(): void {
    this.roundId++;
  }

  private clearResults(): void {
    this.winners = [];
    this.winnerSnapshot = null;
    this.result = null;
    this.resultFinalized = false;
  }

  private deferMarbleCleanup(): void {
    const simulation = this.simulation;
    if (this.hasDeferredCleanup(simulation)) return;
    this.deferredCleanup.push({ simulation, disposeAfterClear: false });
    this.scheduleDeferredCleanup();
  }

  private forgetDeferredCleanup(simulation: RaceSimulation): void {
    const index = this.deferredCleanup.findIndex(({ simulation: candidate }) => candidate === simulation);
    if (index < 0) return;
    this.deferredCleanup.splice(index, 1);
    this.cancelDeferredCleanupSchedule();
    this.scheduleDeferredCleanup();
  }

  private deferCurrentMarbleCleanup(): void {
    if (this.simulation.getCount() > 0 && !this.hasDeferredCleanup(this.simulation)) {
      this.deferMarbleCleanup();
    }
  }

  private clearCurrentMarbles(): void {
    // Never synchronously flush a deferred world. User actions may arrive
    // while its background cleanup is in progress; leave ownership with the
    // chunk scheduler and let a subsequent world replacement discard the
    // record after resetWorld() has made the old bodies unreachable.
    this.deferCurrentMarbleCleanup();
  }

  private cancelDeferredCleanupSchedule(): void {
    if (!this.deferredCleanupCancel) return;
    this.deferredCleanupCancel?.();
    this.deferredCleanupCancel = null;
  }

  private retireSimulation(simulation: RaceSimulation): void {
    if (simulation === this.simulation) return;
    const existing = this.deferredCleanup.find(({ simulation: candidate }) => candidate === simulation);
    if (existing) {
      existing.disposeAfterClear = true;
      return;
    }
    this.deferredCleanup.push({ simulation, disposeAfterClear: true });
    this.scheduleDeferredCleanup();
  }

  private hasDeferredCleanup(simulation: RaceSimulation): boolean {
    return this.deferredCleanup.some(({ simulation: candidate }) => candidate === simulation);
  }

  private scheduleDeferredCleanup(): void {
    if (this.deferredCleanupCancel || this.deferredCleanup.length === 0) return;
    this.deferredCleanupCancel = this.scheduleLowPriority(() => {
      this.deferredCleanupCancel = null;
      this.runDeferredCleanupBatch();
    });
  }

  private runDeferredCleanupBatch(): void {
    const cleanup = this.deferredCleanup[0];
    if (!cleanup) return;

    const complete = cleanup.simulation.clearMarblesBatch(MARBLE_CLEANUP_BATCH_SIZE);
    if (!complete) {
      this.scheduleDeferredCleanup();
      return;
    }

    this.deferredCleanup.shift();
    if (cleanup.disposeAfterClear || cleanup.simulation !== this.simulation) cleanup.simulation.dispose();
    this.scheduleDeferredCleanup();
  }

  /**
   * Run one low-priority slice after a paint opportunity when rAF is the only
   * browser scheduling primitive available. The callback itself never does
   * cleanup directly from the rAF turn.
   */
  private scheduleLowPriority(callback: () => void): () => void {
    const scope = globalThis as typeof globalThis & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
      requestAnimationFrame?: (callback: () => void) => number;
      cancelAnimationFrame?: (handle: number) => void;
    };
    if (typeof scope.requestIdleCallback === 'function') {
      const handle = scope.requestIdleCallback(callback, { timeout: 1000 });
      return () => scope.cancelIdleCallback?.(handle);
    }
    if (typeof scope.requestAnimationFrame === 'function') {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const frame = scope.requestAnimationFrame(() => {
        timer = setTimeout(callback, 0);
      });
      return () => {
        scope.cancelAnimationFrame?.(frame);
        if (timer !== null) clearTimeout(timer);
      };
    }
    const timer = setTimeout(callback, 0);
    return () => clearTimeout(timer);
  }
}

function yieldToHost(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
