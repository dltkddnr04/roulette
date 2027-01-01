import type { FairnessWorkerPoolLike } from '../fairnessWorkerPool';
import type { HeadlessSimulationRequest } from '../headlessSimulation';
import { getMarbleSpawnLayout } from '../utils/marbleSpawn';
import type { Seed } from '../utils/random';
import type { FairnessSearchContext } from './context';
import type { DiagnosticSink, FairnessHeadlessRunner } from './contracts';
import { createEligibilityCheck, type SearchResult } from './eligibility';
import { FairnessCancelledError, isCancellationError, isWorkerPoolUnavailableError } from './errors';

type Attempt = { index: number; seed: Seed; outcome?: Outcome };
type Outcome = { ids: readonly number[] } | { error: unknown };
type Execution = {
  signal: AbortSignal;
  nextSeed: () => Seed;
  stepLimit: number;
  serial: FairnessHeadlessRunner;
  pool: FairnessWorkerPoolLike | null;
  disablePool: () => void;
  diagnostic: DiagnosticSink;
};

function setupFor(context: FairnessSearchContext): Omit<HeadlessSimulationRequest, 'seed'> {
  const { stage, skillsEnabled, winnerRange } = context.request;
  return {
    stage,
    participants: context.participants,
    totalCount: context.totalCount,
    spawnPositions: getMarbleSpawnLayout(context.totalCount, stage.spawn).positions,
    skillsEnabled,
    targetRank: winnerRange.end,
  };
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new FairnessCancelledError();
}

async function simulate(run: () => Promise<readonly number[]>): Promise<Outcome> {
  try {
    return { ids: await run() };
  } catch (error) {
    return { error };
  }
}

// A wake-up has no payload. Completed results live on the issued attempts,
// so out-of-order replies cannot change the order in which seeds are judged.
// One suspend point avoids repeatedly subscribing to every unfinished job.
class WorkerWindow {
  private readonly controller = new AbortController();
  private readonly limit: number;
  private wake: (() => void) | null = null;
  private waitingForReady = false;
  private reported = 0;
  private failed = false;
  private planId: string | null = null;

  constructor(
    private readonly pool: FairnessWorkerPoolLike,
    private readonly setup: Omit<HeadlessSimulationRequest, 'seed'>,
    private readonly execution: Execution,
    private readonly report: DiagnosticSink
  ) {
    this.limit = Number.isSafeInteger(pool.concurrency) && pool.concurrency > 0 ? pool.concurrency : 1;
    execution.signal.addEventListener('abort', this.close, { once: true });
  }

  readonly close = (): void => {
    this.execution.signal.removeEventListener('abort', this.close);
    this.controller.abort();
    this.notify();
  };

  private notify(): void {
    this.wake?.();
    this.wake = null;
  }

  async configure(context: FairnessSearchContext): Promise<void> {
    if (!this.pool.configurePlan || !this.pool.runPlan) return;
    // Plan installation is shared. Subscribe before calling the pool since
    // even a synchronous cancellation must release this search's waiter.
    const interrupted = new Promise<null>((resolve) => {
      this.wake = () => resolve(null);
    });
    try {
      checkSignal(this.execution.signal);
      const configuring = this.pool.configurePlan({
        planId: context.planId,
        generation: context.generation,
        ...this.setup,
      });
      this.planId = await Promise.race([configuring, interrupted]);
      checkSignal(this.execution.signal);
    } catch (error) {
      if (this.execution.signal.aborted || isCancellationError(error)) throw new FairnessCancelledError();
      this.failed = true;
    } finally {
      this.wake = null;
    }
  }

  private parallelism(): number {
    const ready = this.pool.readyConcurrency;
    const current =
      typeof ready === 'number' && Number.isSafeInteger(ready) ? Math.max(1, Math.min(this.limit, ready)) : this.limit;
    if (current !== this.reported) {
      this.reported = current;
      this.report('search.ready-concurrency', { readyConcurrency: current });
    }
    return current;
  }

  private async waitForMoreWorkers(ready: number): Promise<void> {
    if (this.waitingForReady || ready >= this.limit || !this.pool.waitForReadyConcurrency) return;
    this.waitingForReady = true;
    try {
      await this.pool.waitForReadyConcurrency(ready + 1, this.controller.signal);
    } catch {
      if (!this.controller.signal.aborted) this.failed = true;
    } finally {
      this.waitingForReady = false;
      this.notify();
    }
  }

  private async launch(attempt: Attempt): Promise<void> {
    const signal = this.controller.signal;
    const stepLimit = this.execution.stepLimit;
    const outcome = await simulate(() =>
      this.planId !== null && this.pool.runPlan
        ? this.pool.runPlan(this.planId, attempt.seed, { signal, stepLimit, attemptIndex: attempt.index })
        : this.pool.run({ ...this.setup, seed: attempt.seed }, { signal, stepLimit })
    );
    if (signal.aborted) return;
    attempt.outcome = outcome;
    if ('error' in outcome && isWorkerPoolUnavailableError(outcome.error)) this.failed = true;
    this.notify();
  }

  /** Limit issued minus committed attempts, including already completed jobs. */
  async waitForHead(
    pending: Attempt[],
    index: number,
    budget: number,
    issue: (attempt: number) => Attempt
  ): Promise<boolean> {
    while (!this.failed && !pending[0]?.outcome) {
      checkSignal(this.execution.signal);
      const ready = this.parallelism();
      while (pending.length < ready && index + pending.length < budget) {
        const attempt = issue(index + pending.length);
        pending.push(attempt);
        void this.launch(attempt);
      }
      if (index + pending.length < budget) void this.waitForMoreWorkers(ready);
      checkSignal(this.execution.signal);
      if (!this.failed)
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
    }
    return !this.failed;
  }
}

function retryOnMainThread(outcome: Outcome | undefined): boolean {
  if (!outcome) return true;
  return 'error' in outcome && (isWorkerPoolUnavailableError(outcome.error) || isCancellationError(outcome.error));
}

/**
 * One cursor and one budget for workers, serial execution and handoff.
 * Infrastructure failure replays only unresolved attempts with the original
 * seeds. Ordinary simulation failures consume an attempt in every mode.
 */
export async function findEligibleSeed(context: FairnessSearchContext, execution: Execution): Promise<SearchResult> {
  const { generation, key, budget } = context;
  const { signal, pool } = execution;
  checkSignal(signal);
  if (budget <= 0) throw new Error('Fairness search has no valid budget');
  const setup = setupFor(context);
  const evaluate = createEligibilityCheck(context);
  const pending: Attempt[] = [];
  let lastError: unknown;
  let fallback = false;
  const report: DiagnosticSink = (phase, details) =>
    execution.diagnostic(phase, { generation, key, ...details, ...(fallback ? { fallback } : {}) });
  const issue = (index: number): Attempt => {
    checkSignal(signal);
    const seed = execution.nextSeed();
    report('search.attempt.start', { attempt: index, seed });
    checkSignal(signal);
    return { index, seed };
  };
  let workers = pool ? new WorkerWindow(pool, setup, execution, report) : null;
  try {
    if (workers) await workers.configure(context);
    for (let index = 0; index < budget; index++) {
      checkSignal(signal);
      if (workers && !(await workers.waitForHead(pending, index, budget, issue))) {
        workers.close();
        workers = null;
        fallback = true;
        execution.disablePool();
      }
      checkSignal(signal);
      const attempt = pending.shift() ?? issue(index);
      const { seed } = attempt;
      let outcome = attempt.outcome;
      if (!outcome || (fallback && retryOnMainThread(outcome))) {
        outcome = await simulate(() => execution.serial({ ...setup, seed }, { signal }));
      }
      checkSignal(signal);
      if ('error' in outcome) {
        if (isCancellationError(outcome.error)) throw new FairnessCancelledError();
        lastError = outcome.error;
      } else {
        const candidate = evaluate(seed, outcome.ids);
        report('search.attempt.commit', { attempt: index, seed, eligible: candidate !== null });
        if (candidate) return candidate;
      }
      // Real worker replies already yield to the event loop. The main-thread
      // runner must also yield between short or immediately failing races.
      if (!workers && index + 1 < budget) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
    throw new Error(`Fairness could not find an eligible winner within ${budget} attempts${detail}`);
  } finally {
    workers?.close();
  }
}
