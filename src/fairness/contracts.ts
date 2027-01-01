import type { StageDef } from '../data/maps';
import type { FairnessDrawPreparedEvent } from '../fairness';
import type { FairnessEventStore } from '../fairnessStore';
import type { FairnessWorkerPoolLike } from '../fairnessWorkerPool';
import type { HeadlessSimulationOptions, HeadlessSimulationRequest } from '../headlessSimulation';
import type { Seed } from '../utils/random';

export type FairnessStartRequest = Readonly<{
  stage: StageDef;
  mapIndex: number;
  participantInputs: readonly string[];
  winnerRange: Readonly<{ start: number; end: number }>;
  skillsEnabled: boolean;
  currentSeed: Seed;
  /** Seed reserved for the next logical round; excluded from policy identity. */
  nextRoundSeed?: Seed;
  /** Allow the first post-reload bootstrap to recover a persisted strict-path seed. */
  allowPersistedReservationSeed?: boolean;
}>;

export type FairnessHeadlessSearchRequest = HeadlessSimulationRequest;

export type FairnessHeadlessRunnerOptions = Readonly<Pick<HeadlessSimulationOptions, 'signal'>>;

export type FairnessHeadlessRunner = (
  request: FairnessHeadlessSearchRequest,
  options?: FairnessHeadlessRunnerOptions
) => Promise<readonly number[]>;

export type FairnessPrecomputedPlan = Readonly<{
  key: string;
  generation: number;
  seed: Seed;
  reservationId?: string;
}>;

export type FairnessPreparedDraw = Readonly<{
  drawId: string;
  key: string;
  generation: number;
  reservationId?: string;
  seed: Seed;
  event: FairnessDrawPreparedEvent;
  expectedWinnerEntryIds: readonly string[] | null;
  /** Kept for singleton-entry callers; grouped draws use entry IDs. */
  expectedWinnerParticipantIds: readonly string[] | null;
  expectedWinnerMarbleIds: readonly number[] | null;
  operationToken: number;
}>;

export type FairnessPrepareDrawOptions = Readonly<{
  /** False defers the detached event copy until its first read. */
  includeEvent?: boolean;
}>;

export type FairnessConfirmationResult = Readonly<{
  confirmed: boolean;
  reason?: string;
}>;

export type DiagnosticSink = (phase: string, details: Record<string, unknown>) => void;

export type FairnessDiagnostic = Readonly<{
  phase: string;
  at: number;
  details?: Readonly<Record<string, unknown>>;
}>;

export type FairnessStateChange = Readonly<{
  external: boolean;
  foreignActiveDraw: boolean;
  autoPrecompute: boolean;
}>;

export type FairnessCoordinatorOptions = Readonly<{
  store?: FairnessEventStore;
  headlessRunner?: FairnessHeadlessRunner;
  workerPool?: FairnessWorkerPoolLike;
  now?: () => number;
  createId?: (prefix: string) => string;
  createCandidateSeed?: () => Seed;
  headlessStepLimit?: number;
  onDiagnostic?: (diagnostic: FairnessDiagnostic) => void;
}>;
