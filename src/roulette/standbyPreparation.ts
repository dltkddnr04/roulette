import type { FairnessPrecomputedPlan as StandbyPlan } from '../fairness/contracts';
import { scheduleBackgroundWork } from '../utils/backgroundWork';
import type { Seed } from '../utils/random';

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
    private readonly prepare: (seed: Seed) => Promise<unknown>,
    private readonly discard: () => void,
    private readonly diagnostic: (name: string, detail: StandbyPlan) => void,
    private readonly scheduleWork = scheduleBackgroundWork
  ) {}

  get token(): number {
    return this.requestToken;
  }

  matchesReady(plan: StandbyPlan, token: number): boolean {
    return this.ready !== null && this.ready.token === token && samePlan(this.ready, plan);
  }

  consumeReady(): void {
    this.ready = null;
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
    if (this.preparing) this.discard();
    this.diagnostic('standby.start', plan);
    const promise = this.prepare(plan.seed);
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
    this.discard();
  }

  private cancelScheduled(): void {
    this.cancelSchedule?.();
    this.cancelSchedule = null;
  }
}
