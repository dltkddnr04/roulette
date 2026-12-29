import { MARBLE_RENDER_DIAMETER } from './data/constants';
import type { StageDef } from './data/maps';
import type { IPhysics } from './IPhysics';
import { Marble } from './marble';
import { Box2dPhysics } from './physics-box2d';
import type { SimulationRuleset } from './simulationRules';
import type { MapEntityRenderState } from './types/MapEntity.type';
import type { MarblePresentationState, MarbleRenderState } from './types/MarbleRenderState.type';
import type { VectorLike } from './types/VectorLike';
import type { Transform } from './utils/interpolation';
import { interpolateTransform } from './utils/interpolation';
import { createRandomSeed, createSeededRandom, type Seed, type SeededRandomSource } from './utils/random';
import { shuffle } from './utils/utils';

export const FIXED_PHYSICS_INTERVAL = 10;
export const MAX_PHYSICS_STEPS_PER_FRAME = 8;
export const MAX_CATCH_UP_PHYSICS_STEPS = 128;

export type MarbleParticipant = Readonly<{
  name: string;
  weight: number;
  count: number;
}>;

export type SimulationStepCallbacks = {
  onImpact: (position: VectorLike) => void;
  onFinish: (marble: MarblePresentationState) => void;
  /** Borrowed snapshots for the duration of this callback. Positions are indexed by marble id. */
  afterStep: (
    tick: number,
    active: readonly { readonly id: number }[],
    positions: readonly Readonly<VectorLike>[]
  ) => number;
  onStepComplete: () => void;
  /**
   * Headless callers can skip interpolation snapshots because they consume
   * only authoritative physics/winner results. Visible simulation keeps the
   * default render-state bookkeeping enabled.
   */
  captureRenderState?: boolean;
  /** Optional owner-level stop hook for lifecycle transitions during a step. */
  shouldContinue?: () => boolean;
};

export type RaceRenderState = {
  marbles: MarbleRenderState[];
  entities: MapEntityRenderState[];
};

/**
 * Build the ready-screen marble representation without touching physics.
 *
 * The order and random-value consumption intentionally mirror
 * `replaceMarbles()`. This keeps Shuffle's visible layout deterministic for a
 * seed while allowing the authoritative Box2D bodies to be created only when
 * a round is actually prepared.
 */
export function createMarblePreviewStates(
  participants: readonly MarbleParticipant[],
  totalCount: number,
  spawnPositions: readonly VectorLike[],
  seed: Seed
): MarbleRenderState[] {
  const randomSource = createSeededRandom(seed);
  const orders = shuffle(
    Array.from({ length: totalCount }, (_, index) => index),
    randomSource
  );
  const states: MarbleRenderState[] = [];

  participants.forEach((participant) => {
    for (let index = 0; index < participant.count; index++) {
      const order = orders.pop() ?? 0;
      const maxCoolTime = 1000 + (1 - participant.weight) * 4000;
      const coolTimeRandom = randomSource.next();
      // Marble construction consumes one additional value when
      // Box2dPhysics.createMarble() generates the fixture density. Keep the
      // preview stream aligned even though the density itself is not rendered.
      randomSource.next();
      states.push({
        id: order,
        name: participant.name || `M${order}`,
        hue: (360 / totalCount) * order,
        size: MARBLE_RENDER_DIAMETER,
        impact: 0,
        coolTime: maxCoolTime * coolTimeRandom,
        maxCoolTime,
        position: { ...spawnPositions[order], angle: 0 },
      });
    }
  });

  return states;
}

export function getStepBudget(updateInterval: number, timeScale: number): number {
  return updateInterval / timeScale;
}

export function preservePhysicsDebt(
  accumulatedTime: number,
  stepBudget: number
): {
  debt: number;
  remainder: number;
} {
  if (accumulatedTime < stepBudget) {
    return { debt: 0, remainder: accumulatedTime };
  }

  const debt = Math.floor(accumulatedTime / stepBudget) * stepBudget;
  return { debt, remainder: accumulatedTime - debt };
}

export class RaceSimulation {
  private readonly physics: IPhysics;
  private readonly randomSource: SeededRandomSource;
  private marbles: Marble[] = [];

  private elapsed = 0;
  private physicsDebt = 0;
  private physicsTick = 0;
  private timeScale = 1;
  private skillsEnabled = true;
  private stage: StageDef | null = null;
  private seed: Seed;
  // An omitted seed gets a new seed whenever participants are rebuilt; an
  // explicit seed keeps the stream stable across those rebuilds.
  private hasExplicitSeed: boolean;

  private previousEntities: readonly Readonly<MapEntityRenderState>[] = [];
  private currentEntities: readonly Readonly<MapEntityRenderState>[] = [];
  // Marble IDs are the dense, shuffled spawn indices. A single position
  // sample per step serves ranking, skills, finish checks and interpolation.
  private readonly stepPositions: Transform[] = [];
  private readonly liveMarbles: MarbleRenderState[] = [];
  private readonly liveEntities: MapEntityRenderState[] = [];
  private readonly movingEntities: MapEntityRenderState[] = [];
  private previousMarbleTransforms: Transform[] = [];
  private currentMarbleTransforms: Transform[] = [];

  constructor(physics?: IPhysics, seed?: Seed) {
    this.seed = seed ?? createRandomSeed();
    this.hasExplicitSeed = seed !== undefined;
    this.randomSource = createSeededRandom(this.seed);
    this.physics = physics ?? new Box2dPhysics(this.randomSource);
  }

  /** Configure the seed for the next participant rebuild without rewinding a running race. */
  setSeed(seed: Seed): void {
    if (typeof seed === 'number' && !Number.isFinite(seed)) {
      throw new Error('Seed must be finite');
    }
    this.seed = seed;
    this.hasExplicitSeed = true;
  }

  getSeed(): Seed {
    return this.seed;
  }

  getSeedMode(): 'random' | 'explicit' {
    return this.hasExplicitSeed ? 'explicit' : 'random';
  }

  getPhysicsTick(): number {
    return this.physicsTick;
  }

  resetPhysicsTick(): void {
    this.physicsTick = 0;
  }

  setRandomSeedMode(): void {
    this.hasExplicitSeed = false;
  }

  /**
   * Reserve the seed that the next rebuild should use. Random-seed mode keeps
   * its existing behavior by choosing one seed per logical rebuild, while an
   * explicit seed remains unchanged.
   */
  prepareSeedForRebuild(): Seed {
    if (!this.hasExplicitSeed) this.seed = createRandomSeed();
    return this.seed;
  }

  useRandomSeed(): void {
    this.setRandomSeedMode();
  }

  setSkillsEnabled(enabled: boolean): void {
    this.skillsEnabled = enabled;
  }

  getSkillsEnabled(): boolean {
    return this.skillsEnabled;
  }

  async init(): Promise<void> {
    await this.physics.init();
  }

  loadStage(stage: StageDef): void {
    this.stage = stage;
    // Loading a stage replaces the physics world. The old Marble objects are
    // just as stale as their bodies, so clear the host-side collection before
    // a subsequent participant rebuild can append the new round.
    this.clearMarbleStateForNewWorld();
    this.physics.loadStage(stage);
    this.resetInterpolationSnapshots();
  }

  /**
   * Load a stage through the optional physics preparation primitives. The
   * synchronous loadStage() API remains the authoritative compatibility path;
   * standby callers use this version to yield between bounded fixture batches.
   */
  async loadStageChunked(
    stage: StageDef,
    batchSize = 32,
    shouldContinue: () => boolean = () => true
  ): Promise<boolean> {
    if (!shouldContinue()) return false;
    this.stage = stage;
    this.clearMarbleStateForNewWorld();
    const beginStageLoad = this.physics.beginStageLoad;
    const loadStageEntityBatch = this.physics.loadStageEntityBatch;
    if (!beginStageLoad || !loadStageEntityBatch) {
      this.physics.loadStage(stage);
      if (!shouldContinue()) return false;
      this.resetInterpolationSnapshots();
      return true;
    }

    beginStageLoad.call(this.physics, stage);
    if (!shouldContinue()) return false;
    await yieldToHost();
    if (!shouldContinue()) return false;

    const effectiveBatchSize = Math.max(1, Math.floor(batchSize));
    let complete = false;
    while (!complete) {
      if (!shouldContinue()) return false;
      complete = loadStageEntityBatch.call(this.physics, effectiveBatchSize);
      if (complete) break;
      if (!shouldContinue()) return false;
      await yieldToHost();
    }

    if (!shouldContinue()) return false;
    this.resetInterpolationSnapshots();
    return shouldContinue();
  }

  private beginMarbleReplacement(seed: Seed, clearExisting: boolean): void {
    if (clearExisting) this.clearMarbles();
    // An in-place replacement reuses the stage. Finish its pending solver
    // step before creating bodies that did not participate in that step.
    if (this.physics.hasPreparedStep) this.physics.step(FIXED_PHYSICS_INTERVAL / 1000);
    this.seed = seed;
    this.randomSource.reset(this.seed);
  }

  replaceMarbles(
    participants: readonly MarbleParticipant[],
    totalCount: number,
    spawnPositions: readonly VectorLike[],
    seed: Seed = this.prepareSeedForRebuild(),
    clearExisting = true
  ): void {
    this.beginMarbleReplacement(seed, clearExisting);

    const orders = this.createMarbleOrders(totalCount);
    participants.forEach((participant) => {
      for (let i = 0; i < participant.count; i++) {
        this.createMarble(participant, orders.pop() || 0, totalCount, spawnPositions);
      }
    });
    this.resetInterpolationSnapshots();
  }

  /**
   * Create the same authoritative marble state as replaceMarbles(), yielding
   * between bounded batches so a standby preparation cannot monopolize a
   * browser task. The random stream and creation order are intentionally
   * identical to the one-shot path.
   */
  async replaceMarblesChunked(
    participants: readonly MarbleParticipant[],
    totalCount: number,
    spawnPositions: readonly VectorLike[],
    seed: Seed = this.prepareSeedForRebuild(),
    clearExisting = true,
    batchSize = 64,
    shouldContinue: () => boolean = () => true
  ): Promise<boolean> {
    if (!shouldContinue()) return false;
    this.beginMarbleReplacement(seed, clearExisting);

    const orders = this.createMarbleOrders(totalCount);
    const effectiveBatchSize = Math.max(1, Math.floor(batchSize));
    let createdSinceYield = 0;
    for (const participant of participants) {
      for (let i = 0; i < participant.count; i++) {
        if (!shouldContinue()) return false;
        this.createMarble(participant, orders.pop() || 0, totalCount, spawnPositions);
        createdSinceYield++;
        if (createdSinceYield < effectiveBatchSize) continue;
        if (!shouldContinue()) return false;
        createdSinceYield = 0;
        await yieldToHost();
        if (!shouldContinue()) return false;
      }
    }
    this.resetInterpolationSnapshots();
    return shouldContinue();
  }

  clearMarbles(): void {
    this.physics.clearMarbles();
    this.clearMarbleStateForNewWorld();
  }

  /** Remove one bounded batch of marble bodies, retaining atomic compatibility. */
  clearMarblesBatch(limit: number): boolean {
    const clearMarblesBatch = this.physics.clearMarblesBatch;
    if (!clearMarblesBatch) {
      this.clearMarbles();
      return true;
    }
    const complete = clearMarblesBatch.call(this.physics, limit);
    if (complete) this.clearMarbleStateForNewWorld();
    return complete;
  }

  resetTiming(): void {
    this.elapsed = 0;
    this.physicsDebt = 0;
    this.timeScale = 1;
  }

  resetInterpolationSnapshots(): void {
    // On visibility changes collapse to the last published tick. The world
    // may already hold the next tick, while stepPositions still holds this one.
    if (!this.physics.hasPreparedStep) {
      this.samplePositions();
      this.captureCurrentMarbleTransforms();
      this.currentEntities = this.physics.getEntityRenderStates();
    }
    this.capturePreviousTransforms();
    this.captureCurrentMarbleTransforms();
  }

  start(ruleset?: SimulationRuleset): void {
    this.physics.start(ruleset);
    this.marbles.forEach((marble) => (marble.isActive = true));
  }

  dispose(): void {
    this.physics.dispose?.();
    this.clearMarbleStateForNewWorld();
    this.previousEntities = [];
    this.currentEntities = [];
  }

  getCount(): number {
    return this.marbles.length;
  }

  getActiveMarblePresentationAt(index: number): MarblePresentationState | undefined {
    return this.marbles[index]?.getPresentationState();
  }

  /** By default callers can retain the snapshot after future renders. */
  getRenderStates(alpha: number, borrow = false): RaceRenderState {
    return {
      marbles: this.getMarbleRenderStates(alpha, borrow),
      entities: this.getInterpolatedEntities(alpha, borrow),
    };
  }

  getEntityRenderStates(alpha: number, borrow = false): MapEntityRenderState[] {
    return this.getInterpolatedEntities(alpha, borrow);
  }

  /** Do only the fixed solver work. Time, snapshots, skills and events wait for advance(). */
  prepareNextStep(): void {
    if (this.marbles.length > 0) this.physics.prepareStep?.(FIXED_PHYSICS_INTERVAL / 1000);
  }

  advance(frameDelta: number, speed: number, fastForwardSpeed: number, callbacks: SimulationStepCallbacks): number {
    return this.advanceWithStepLimit(frameDelta, speed, fastForwardSpeed, callbacks, MAX_PHYSICS_STEPS_PER_FRAME).alpha;
  }

  /** Run an exact number of production fixed steps without adding wall time. */
  advanceExactSteps(stepCount: number, callbacks: SimulationStepCallbacks): number {
    const target = Math.max(0, Math.floor(stepCount));
    const captureRenderState = callbacks.captureRenderState !== false;
    let completed = 0;
    while (completed < target) {
      if (callbacks.shouldContinue && !callbacks.shouldContinue()) break;
      this.completePhysicsStep(callbacks, captureRenderState);
      completed++;
      callbacks.onStepComplete();
      if (callbacks.shouldContinue && !callbacks.shouldContinue()) break;
    }
    return completed;
  }

  /** Advance accumulated elapsed time in bounded chunks while preserving dynamic timeScale debt. */
  advanceCatchUp(
    frameDelta: number,
    speed: number,
    fastForwardSpeed: number,
    callbacks: SimulationStepCallbacks,
    stepLimit = MAX_CATCH_UP_PHYSICS_STEPS
  ): number {
    return this.advanceWithStepLimit(frameDelta, speed, fastForwardSpeed, callbacks, Math.max(1, Math.floor(stepLimit)))
      .steps;
  }

  hasPendingPhysicsSteps(): boolean {
    return this.physicsDebt + this.elapsed >= getStepBudget(FIXED_PHYSICS_INTERVAL, this.timeScale);
  }

  private advanceWithStepLimit(
    frameDelta: number,
    speed: number,
    fastForwardSpeed: number,
    callbacks: SimulationStepCallbacks,
    stepLimit: number
  ): { alpha: number; steps: number } {
    this.elapsed += frameDelta * speed * fastForwardSpeed;
    const captureRenderState = callbacks.captureRenderState !== false;

    let accumulatedTime = this.physicsDebt + this.elapsed;
    this.physicsDebt = 0;
    let physicsSteps = 0;

    // Keep each Box2D step fixed at 10ms. Normal frames use a small cap;
    // replay catch-up uses the same accumulator with a larger yielding cap.
    while (physicsSteps < stepLimit) {
      const stepBudget = getStepBudget(FIXED_PHYSICS_INTERVAL, this.timeScale);
      if (accumulatedTime < stepBudget) break;

      this.completePhysicsStep(callbacks, captureRenderState);

      accumulatedTime -= stepBudget;
      physicsSteps++;
      callbacks.onStepComplete();
      if (callbacks.shouldContinue && !callbacks.shouldContinue()) break;
    }

    const stepBudget = getStepBudget(FIXED_PHYSICS_INTERVAL, this.timeScale);
    const preserved = preservePhysicsDebt(accumulatedTime, stepBudget);
    this.physicsDebt = preserved.debt;
    this.elapsed = preserved.remainder;

    return { alpha: this.elapsed / stepBudget, steps: physicsSteps };
  }

  private completePhysicsStep(callbacks: SimulationStepCallbacks, captureRenderState: boolean): void {
    if (captureRenderState) this.capturePreviousTransforms();
    this.physics.step(FIXED_PHYSICS_INTERVAL / 1000);
    this.physicsTick++;
    this.samplePositions();
    if (this.marbles.length > 1) this.sortByHeight();
    if (captureRenderState) {
      this.currentEntities = this.physics.getEntityRenderStates();
    }
    this.updateMarbles(callbacks);

    this.timeScale = callbacks.afterStep(this.physicsTick, this.marbles, this.stepPositions);
    if (captureRenderState) this.captureCurrentMarbleTransforms();
  }

  private sortByHeight(): void {
    const marbles = this.marbles;
    const positions = this.stepPositions;
    // Adjacent 10ms samples are nearly ordered. Bound insertion work on
    // shuffled starts and bursts of overtakes by falling back to native sort.
    let budget = marbles.length * 2;
    for (let i = 1; i < marbles.length; i++) {
      const marble = marbles[i];
      const y = positions[marble.id].y;
      let j = i;
      while (j > 0) {
        const previous = marbles[j - 1];
        if ((positions[previous.id].y - y || marble.id - previous.id) >= 0) break;
        marbles[j] = previous;
        j--;
      }
      if (j === i) continue;
      marbles[j] = marble;
      budget -= i - j;
      if (budget <= 0) {
        marbles.sort((a, b) => positions[b.id].y - positions[a.id].y || a.id - b.id);
        break;
      }
    }
  }

  private updateMarbles(callbacks: SimulationStepCallbacks): void {
    let finishedIds: number[] | undefined;
    let remaining = 0;
    const finishY = this.stage?.finish.y;

    for (const marble of this.marbles) {
      const position = this.stepPositions[marble.id];
      marble.update(FIXED_PHYSICS_INTERVAL, this.skillsEnabled, position);
      if (marble.skill) {
        callbacks.onImpact({ x: position.x, y: position.y });
        this.physics.impact(marble.id, this.stepPositions);
      }
      if (finishY !== undefined && position.y > finishY) {
        (finishedIds ??= []).push(marble.id);
        callbacks.onFinish(marble.getPresentationState());
      } else {
        this.marbles[remaining++] = marble;
      }
    }

    // Impacts later in this step still act on all bodies. Retire finishers
    // only after the last marble has consumed its deterministic update.
    this.marbles.length = remaining;
    if (finishedIds) for (const id of finishedIds) this.physics.removeMarble(id);
  }

  private capturePreviousTransforms(): void {
    const previous = this.previousMarbleTransforms;
    this.previousMarbleTransforms = this.currentMarbleTransforms;
    this.currentMarbleTransforms = previous;
    this.previousEntities = this.currentEntities;
  }

  private samplePositions(): void {
    for (const marble of this.marbles) {
      this.stepPositions[marble.id] = marble.getSimulationPosition(this.stepPositions[marble.id]);
    }
  }

  private captureCurrentMarbleTransforms(): void {
    for (const { id } of this.marbles) {
      const position = this.stepPositions[id];
      const target = this.currentMarbleTransforms[id];
      if (target) {
        target.x = position.x;
        target.y = position.y;
        target.angle = position.angle;
      } else {
        this.currentMarbleTransforms[id] = { ...position };
      }
    }
  }

  private clearMarbleStateForNewWorld(): void {
    this.marbles = [];
    this.liveMarbles.length = 0;
    this.liveEntities.length = 0;
    this.movingEntities.length = 0;
    this.stepPositions.length = 0;
    this.previousMarbleTransforms.length = 0;
    this.currentMarbleTransforms.length = 0;
  }

  private getMarbleRenderStates(alpha: number, borrow: boolean): MarbleRenderState[] {
    const frames = borrow ? this.liveMarbles : [];
    frames.length = this.marbles.length;
    for (let i = 0; i < this.marbles.length; i++) {
      const marble = this.marbles[i];
      const current = this.currentMarbleTransforms[marble.id] ?? marble.getSimulationPosition();
      const previous = this.previousMarbleTransforms[marble.id] ?? current;
      frames[i] = borrow
        ? marble.getLiveRenderState(previous, current, alpha)
        : marble.getRenderState(interpolateTransform(previous, current, alpha));
    }
    return frames;
  }

  private getInterpolatedEntities(alpha: number, borrow: boolean): MapEntityRenderState[] {
    // Avoid rebuilding a map on every fixed step. Indices only move when an
    // obstacle disappears, and only visible frames need the matching pair.
    let byId: Map<number, Readonly<MapEntityRenderState>> | undefined;
    const frames = borrow ? this.liveEntities : [];
    frames.length = this.currentEntities.length;
    for (let index = 0; index < this.currentEntities.length; index++) {
      const entity = this.currentEntities[index];
      let previous: Readonly<MapEntityRenderState> | undefined = this.previousEntities[index];
      if (previous?.id !== entity.id) {
        byId ??= new Map(this.previousEntities.map((item) => [item.id, item]));
        previous = byId.get(entity.id);
      }
      if (
        previous === entity ||
        !previous ||
        (previous.x === entity.x && previous.y === entity.y && previous.angle === entity.angle)
      ) {
        frames[index] = borrow ? entity : { ...entity };
        continue;
      }

      // Keep writable interpolation buffers separate from frozen static
      // physics snapshots. A breakable obstacle can shift the next index.
      let frame = borrow ? this.movingEntities[index] : undefined;
      if (!frame || frame.id !== entity.id || frame.shape !== entity.shape) {
        frame = { ...entity };
        if (borrow) this.movingEntities[index] = frame;
      }
      interpolateTransform(previous, entity, alpha, frame);
      frames[index] = frame;
    }
    return frames;
  }

  private createMarbleOrders(totalCount: number): number[] {
    return shuffle(
      Array(totalCount)
        .fill(0)
        .map((_, i) => i),
      this.randomSource
    );
  }

  private createMarble(
    participant: MarbleParticipant,
    order: number,
    totalCount: number,
    spawnPositions: readonly VectorLike[]
  ): void {
    this.marbles.push(
      new Marble(
        this.physics,
        order,
        totalCount,
        spawnPositions[order],
        this.randomSource,
        participant.name,
        participant.weight
      )
    );
  }
}

async function yieldToHost(): Promise<void> {
  await new Promise<void>((resolve) => {
    if (typeof setTimeout === 'function') setTimeout(resolve, 0);
    else resolve();
  });
}
