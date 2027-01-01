import type { StageDef } from './data/maps';
import { type MarbleParticipant, RaceSimulation, type SimulationStepCallbacks } from './raceSimulation';
import type { SimulationRuleset } from './simulationRules';
import type { VectorLike } from './types/VectorLike';
import type { Seed } from './utils/random';
import { createSeededRandom } from './utils/random';
import { createMarbleOrder } from './utils/utils';

export const DEFAULT_HEADLESS_STEP_LIMIT = 30000;

export type HeadlessSimulationRequest = Readonly<{
  rulesetVersion?: SimulationRuleset;
  seed: Seed;
  stage: StageDef;
  participants: readonly MarbleParticipant[];
  totalCount: number;
  spawnPositions: readonly VectorLike[];
  skillsEnabled: boolean;
  targetRank: number;
}>;

export type HeadlessSimulationOptions = Readonly<{
  stepLimit?: number;
  signal?: AbortSignal;
}>;

export class HeadlessSimulationCancelledError extends Error {
  constructor() {
    super('Headless simulation was cancelled');
    this.name = 'HeadlessSimulationCancelledError';
  }
}

export type HeadlessSimulationResult = Readonly<{
  finishedMarbleIds: readonly number[];
  steps: number;
}>;

function validateStepLimit(stepLimit: number): void {
  if (!Number.isSafeInteger(stepLimit) || stepLimit <= 0) {
    throw new Error('Headless simulation step limit must be a positive safe integer');
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HeadlessSimulationCancelledError();
}

/**
 * Run the authoritative RaceSimulation loop without any renderer or UI.
 * `stepLimit` limits host advances, preserving the existing fairness runner
 * budget while `steps` reports completed fixed physics steps.
 */
export async function simulateHeadlessRace(
  request: HeadlessSimulationRequest,
  options: HeadlessSimulationOptions = {}
): Promise<HeadlessSimulationResult> {
  const stepLimit = options.stepLimit ?? DEFAULT_HEADLESS_STEP_LIMIT;
  const signal = options.signal;
  validateStepLimit(stepLimit);
  throwIfAborted(signal);

  const simulation = new RaceSimulation(undefined, request.seed);
  try {
    throwIfAborted(signal);
    await simulation.init();
    throwIfAborted(signal);
    simulation.loadStage(request.stage);
    throwIfAborted(signal);
    simulation.setSkillsEnabled(request.skillsEnabled);
    throwIfAborted(signal);
    simulation.replaceMarbles(request.participants, request.totalCount, request.spawnPositions);
    throwIfAborted(signal);
    simulation.start(request.rulesetVersion);
    throwIfAborted(signal);

    const finishedMarbleIds: number[] = [];
    let steps = 0;
    let advances = 0;
    const callbacks: SimulationStepCallbacks = {
      onImpact() {},
      onFinish(marble) {
        finishedMarbleIds.push(marble.id);
      },
      afterStep: () => 1,
      onStepComplete() {
        steps++;
      },
      captureRenderState: false,
    };
    while (finishedMarbleIds.length <= request.targetRank && advances < stepLimit) {
      simulation.advance(80, 1, 1, callbacks);
      throwIfAborted(signal);
      advances++;
      if (advances % 16 === 0) {
        await yieldToHost();
        throwIfAborted(signal);
      }
    }

    if (finishedMarbleIds.length <= request.targetRank) {
      throw new Error('Headless simulation did not reach the requested rank');
    }
    return { finishedMarbleIds: finishedMarbleIds.slice(0, request.targetRank + 1), steps };
  } finally {
    simulation.dispose();
  }
}

export function mapMarbleIdsToLabels(
  seed: Seed,
  participants: readonly Readonly<{ label: string; count: number }>[]
): Map<number, string> {
  return mapAssignedMarbles(seed, participants, (row) => row.label);
}

export function mapAssignedMarbles<T extends { count: number }>(
  seed: Seed,
  rows: readonly T[],
  labelFor: (row: T) => string
): Map<number, string> {
  const totalCount = rows.reduce((total, row) => total + row.count, 0);
  const orders = createMarbleOrder(totalCount, createSeededRandom(seed));
  const labels = new Map<number, string>();
  let remaining = totalCount;
  for (const row of rows) {
    const label = labelFor(row);
    for (let i = 0; i < row.count; i++) labels.set(orders[--remaining], label);
  }
  return labels;
}

let hostYieldChannel: MessageChannel | null = null;
const hostYieldWaiters: Array<() => void> = [];

function getHostYieldChannel(): MessageChannel | null {
  // Browser windows and workers can reuse a channel. In Node, a listening
  // MessagePort keeps the process alive and may starve timer-based aborts.
  if (typeof MessageChannel !== 'function' || typeof globalThis.addEventListener !== 'function') return null;
  if (hostYieldChannel) return hostYieldChannel;

  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    hostYieldWaiters.shift()?.();
  };
  hostYieldChannel = channel;
  return channel;
}

function yieldToHost(): Promise<void> {
  const channel = getHostYieldChannel();
  if (!channel) {
    return new Promise<void>((resolve) => {
      if (typeof setTimeout === 'function') setTimeout(resolve, 0);
      else resolve();
    });
  }

  return new Promise<void>((resolve) => {
    hostYieldWaiters.push(resolve);
    channel.port2.postMessage(undefined);
  });
}
