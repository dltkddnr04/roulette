import type { Seed } from '../utils/random';
import { type FairnessSearchContext, sameSearchRequest } from './context';
import type { FairnessCoordinatorOptions, FairnessPrecomputedPlan, FairnessStartRequest } from './contracts';
import type { PreparedDrawDraft } from './draw';
import type { SearchResult } from './eligibility';
import { FairnessCancelledError, isCancellationError } from './errors';
import { SearchExecutor } from './executor';
import type { SearchDiagnostic } from './orderedSearch';

export type SearchCandidate = SearchResult & { draft: PreparedDrawDraft };
type SearchWork = { controller: AbortController; promise: Promise<SearchCandidate> };
type PendingPrecompute = {
  timer: ReturnType<typeof setTimeout>;
  resolve: (plan: FairnessPrecomputedPlan | null) => void;
};

/**
 * Keep one logical search per coordinator. A generation fences updates after
 * policy changes. The context key also fences competing requests in the same
 * generation. The physical seed only matters on the unconstrained fast path.
 */
export class SearchCache {
  readonly executor: SearchExecutor;
  private revision = 0;
  private context: FairnessSearchContext | null = null;
  private work: SearchWork | null = null;
  private candidate: SearchCandidate | null = null;
  private scheduled: PendingPrecompute | null = null;
  private closed = false;

  constructor(
    options: FairnessCoordinatorOptions,
    private readonly diagnostic: SearchDiagnostic
  ) {
    this.executor = new SearchExecutor(options, diagnostic);
  }

  get generation(): number {
    return this.revision;
  }

  assertCurrent(generation: number) {
    if (this.closed || this.revision !== generation) throw new FairnessCancelledError();
  }

  assertContext(context: FairnessSearchContext) {
    this.assertCurrent(context.generation);
    if (this.context !== context) throw new FairnessCancelledError();
  }

  lookup(request: FairnessStartRequest, generation = this.revision): FairnessSearchContext | null {
    const context = this.context;
    return context && context.generation === generation && sameSearchRequest(context.request, request) ? context : null;
  }

  remember(context: FairnessSearchContext): FairnessSearchContext {
    this.assertCurrent(context.generation);
    if (this.context?.key === context.key) return this.context;
    this.clear();
    this.context = context;
    return context;
  }

  private clear(): void {
    this.work?.controller.abort();
    this.work = null;
    if (this.context?.mustSearch) this.executor.dropPlan(this.context.planId);
    this.context = null;
    this.candidate = null;
  }

  invalidate(): void {
    this.revision++;
    this.cancelScheduled();
    this.clear();
  }

  dispose(): void {
    this.closed = true;
    this.invalidate();
    this.executor.disable();
  }

  cancelScheduled(): void {
    if (!this.scheduled) return;
    clearTimeout(this.scheduled.timer);
    this.scheduled.resolve(null);
    this.scheduled = null;
  }

  schedule(delay: number, run: () => Promise<FairnessPrecomputedPlan | null>): Promise<FairnessPrecomputedPlan | null> {
    this.cancelScheduled();
    if (this.closed) return Promise.resolve(null);
    if (delay <= 0) return run().catch(() => null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.scheduled = null;
        void run().then(resolve, () => resolve(null));
      }, delay);
      this.scheduled = { timer, resolve };
    });
  }

  prepare(
    context: FairnessSearchContext,
    seed: Seed,
    draft: (seed: Seed) => PreparedDrawDraft
  ): Promise<SearchCandidate> {
    const { generation, key } = context;
    this.assertContext(context);
    if (this.candidate && (context.mustSearch || this.candidate.seed === seed)) {
      this.diagnostic('search.cache-hit', { generation, key });
      return Promise.resolve(this.candidate);
    }
    if (!context.mustSearch) {
      this.candidate = { seed, winnerEntryIds: [], winnerMarbleIds: [], draft: draft(seed) };
      return Promise.resolve(this.candidate);
    }
    if (this.work) {
      this.diagnostic('search.join', { generation, key });
      return this.work.promise;
    }

    this.diagnostic('search.start', { generation, key, budget: context.budget });
    const controller = new AbortController();
    const promise = this.executor
      .run(context, controller.signal)
      .then(
        (result) => {
          this.assertCurrent(generation);
          if (controller.signal.aborted || this.context !== context) throw new FairnessCancelledError();
          const candidate = { ...result, draft: draft(result.seed) };
          this.diagnostic('search.complete', { generation, key, seed: result.seed });
          this.candidate = candidate;
          return candidate;
        },
        (error: unknown) => {
          this.diagnostic('search.end', { generation, key, cancelled: isCancellationError(error) });
          throw error;
        }
      )
      .finally(() => {
        if (this.work?.controller === controller) this.work = null;
      });
    this.work = { controller, promise };
    return promise;
  }

  consume(context: FairnessSearchContext): void {
    if (this.context === context && context.mustSearch) this.candidate = null;
  }
}
