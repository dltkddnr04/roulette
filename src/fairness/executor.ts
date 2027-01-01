import { createFairnessCandidateSeed } from '../fairness';
import type { FairnessWorkerPoolLike } from '../fairnessWorkerPool';
import { DEFAULT_HEADLESS_STEP_LIMIT, simulateHeadlessRace } from '../headlessSimulation';
import type { Seed } from '../utils/random';
import type { FairnessSearchContext } from './context';
import type {
  FairnessCoordinatorOptions,
  FairnessHeadlessRunner,
  FairnessHeadlessRunnerOptions,
  FairnessHeadlessSearchRequest,
} from './contracts';
import { findEligibleSeed, type SearchDiagnostic } from './orderedSearch';

export async function runHeadlessRace(
  request: FairnessHeadlessSearchRequest,
  stepLimit = DEFAULT_HEADLESS_STEP_LIMIT,
  options: FairnessHeadlessRunnerOptions = {}
): Promise<readonly number[]> {
  const result = await simulateHeadlessRace(request, { stepLimit, signal: options.signal });
  return result.finishedMarbleIds;
}

/** Lazily acquire workers. An injected pool is owned by its caller. */
export class SearchExecutor {
  readonly stepLimit: number;
  private readonly injected?: FairnessWorkerPoolLike;
  private readonly serial: FairnessHeadlessRunner;
  private readonly nextSeed: () => Seed;
  private disabled: boolean;
  private owned: Promise<FairnessWorkerPoolLike | null> | null = null;
  constructor(
    options: FairnessCoordinatorOptions,
    private readonly diagnostic: SearchDiagnostic
  ) {
    this.stepLimit = options.headlessStepLimit ?? DEFAULT_HEADLESS_STEP_LIMIT;
    this.injected = options.workerPool;
    this.nextSeed = options.createCandidateSeed ?? createFairnessCandidateSeed;
    this.serial = options.headlessRunner ?? ((request, opts) => runHeadlessRace(request, this.stepLimit, opts));
    this.disabled = !!options.headlessRunner && !this.injected;
  }

  private pool(): Promise<FairnessWorkerPoolLike | null> {
    if (this.disabled) return Promise.resolve(null);
    if (this.injected) return Promise.resolve(this.injected);
    this.owned ??= import('../fairnessWorkerPool')
      .then(({ FairnessWorkerPool }) => {
        if (this.disabled) return null;
        const pool = new FairnessWorkerPool();
        return pool.supported ? pool : null;
      })
      .catch(() => null);
    return this.owned;
  }

  warmUp(): void {
    void this.pool()
      .then((pool) => pool?.warmUp?.())
      .catch(() => this.disable());
  }

  dropPlan(planId: string): void {
    if (this.injected) this.injected.dropPlan?.(planId);
    else void this.owned?.then((pool) => pool?.dropPlan?.(planId));
  }

  disable(): void {
    this.disabled = true;
    void this.owned?.then((pool) => pool?.dispose?.());
    this.owned = null;
  }

  async run(context: FairnessSearchContext, signal: AbortSignal) {
    const pool = await this.pool();
    return findEligibleSeed(context, {
      signal,
      pool,
      nextSeed: this.nextSeed,
      stepLimit: this.stepLimit,
      serial: this.serial,
      diagnostic: this.diagnostic,
      disablePool: () => this.disable(),
    });
  }
}
