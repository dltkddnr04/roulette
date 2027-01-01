import type { FairnessPrecomputedPlan as StandbyPlan } from '../fairness/contracts';
import type { RoundSession } from '../roundSession';
import { scheduleBackgroundWork } from '../utils/backgroundWork';
import type { MarbleSpawnLayout } from '../utils/marbleSpawn';

type OwnedPlan = StandbyPlan & { token: number };
type Preparation = OwnedPlan & { promise: Promise<unknown> };

function samePlan(left: StandbyPlan, right: StandbyPlan): boolean {
  return (
    left.key === right.key &&
    left.generation === right.generation &&
    left.seed === right.seed &&
    left.reservationId === right.reservationId
  );
}

/** Owns speculative physics preparation. Invalidated work may settle, but cannot become ready. */
export class StandbyPreparation {
  private requestToken = 0;
  private cancelSchedule: (() => void) | null = null;
  private scheduled: OwnedPlan | null = null;
  private preparing: Preparation | null = null;
  private ready: OwnedPlan | null = null;

  constructor(
    private readonly world: Pick<
      RoundSession,
      'prepareAuthoritativeStandby' | 'discardAuthoritativeStandby' | 'adoptPreparedAuthoritativeRound'
    >,
    private readonly diagnostic: (name: string, detail: StandbyPlan) => void,
    private readonly scheduleWork = scheduleBackgroundWork
  ) {}

  get token(): number {
    return this.requestToken;
  }

  matchesReady(plan: StandbyPlan, token: number): boolean {
    return this.ready !== null && this.ready.token === token && samePlan(this.ready, plan);
  }

  adopt(plan: StandbyPlan): MarbleSpawnLayout | null {
    // The session checks map, skills, seed and exact roster again. An old
    // reservation may share a physical world only when all four match.
    const layout = this.world.adoptPreparedAuthoritativeRound(plan.seed);
    if (layout) {
      this.ready = null;
      this.diagnostic('start.standby-adopt', plan);
    }
    return layout;
  }

  waitFor(plan: StandbyPlan): Promise<unknown> | null {
    this.startScheduled(plan, this.requestToken);
    const work = this.preparationFor(plan, this.requestToken);
    if (work) this.diagnostic('start.standby-wait', plan);
    return work;
  }

  preparationFor(plan: StandbyPlan, token: number): Promise<unknown> | null {
    return this.preparing && this.preparing.token === token && samePlan(this.preparing, plan)
      ? this.preparing.promise
      : null;
  }

  schedule(plan: StandbyPlan, token: number): void {
    if (token !== this.requestToken || this.matchesReady(plan, token)) return;
    if (this.scheduled?.token === token && samePlan(this.scheduled, plan)) return;
    if (this.preparing?.token === token && samePlan(this.preparing, plan)) return;

    this.ready = null;
    this.cancelScheduled();
    const scheduled = { ...plan, token };
    this.scheduled = scheduled;
    this.diagnostic('standby.scheduled', plan);
    this.cancelSchedule = this.scheduleWork(() => {
      if (this.scheduled !== scheduled) return;
      this.cancelSchedule = null;
      this.startScheduled(plan, token);
    });
  }

  startScheduled(plan: StandbyPlan, token: number): void {
    if (
      token !== this.requestToken ||
      !this.scheduled ||
      this.scheduled.token !== token ||
      !samePlan(this.scheduled, plan)
    )
      return;
    this.cancelScheduled();
    this.scheduled = null;
    if (this.preparationFor(plan, token)) return;
    if (this.preparing) this.world.discardAuthoritativeStandby();
    this.diagnostic('standby.start', plan);
    let promise: Promise<unknown>;
    try {
      promise = this.world.prepareAuthoritativeStandby(plan.seed);
    } catch {
      // Construction is speculative. Start can still build the same seed
      // synchronously if this allocation failed before returning a promise.
      this.preparing = null;
      return;
    }
    this.preparing = { ...plan, token, promise };
    void promise.then(
      (layout) => {
        if (this.preparing?.promise !== promise) return;
        this.preparing = null;
        if (layout && token === this.requestToken && plan.reservationId) {
          this.ready = { ...plan, token };
          this.diagnostic('start.ready-to-start', plan);
        }
      },
      () => {
        if (this.preparing?.promise === promise) this.preparing = null;
      }
    );
  }

  invalidate(): void {
    this.requestToken++;
    this.cancelScheduled();
    this.scheduled = null;
    this.ready = null;
    this.preparing = null;
    this.world.discardAuthoritativeStandby();
  }

  private cancelScheduled(): void {
    this.cancelSchedule?.();
    this.cancelSchedule = null;
  }
}
