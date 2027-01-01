import type { StageDef } from './data/maps';
import type { SimulationRuleset } from './simulationRules';
import type { MapEntityRenderState } from './types/MapEntity.type';
import type { Transform } from './utils/interpolation';

export interface IPhysics {
  init(): Promise<void>;

  clearEntities(): void;

  clearMarbles(): void;

  /** Remove at most `limit` marble bodies. Returns true when complete. */
  clearMarblesBatch?(limit: number): boolean;

  resetWorld(): void;

  loadStage(stage: StageDef): void;

  /** Begin a stage load that can be continued in bounded batches. */
  beginStageLoad?(stage: StageDef): void;

  /** Create at most `limit` stage fixture work units. Returns true when complete. */
  loadStageEntityBatch?(limit: number): boolean;

  createMarble(id: number, x: number, y: number): void;

  shakeMarble(id: number): void;

  removeMarble(id: number): void;

  /** A fresh transform unless a scratch buffer is supplied. Center-only
   * physics consumers can opt out of reading rotation (angle is then zero). */
  getMarblePosition(id: number, target?: Transform, readAngle?: boolean): Transform | undefined;

  /** A transform snapshot that remains valid after later physics steps. */
  getEntityRenderStates(): readonly Readonly<MapEntityRenderState>[];

  impact(id: number, positions?: readonly Transform[]): void;

  start(ruleset?: SimulationRuleset): void;

  /** Optional one-step lookahead. Only step() may publish contacts or consume it. */
  readonly hasPreparedStep?: boolean;
  prepareStep?(deltaSeconds: number): void;
  step(deltaSeconds: number): void;

  dispose?(): void;
}
