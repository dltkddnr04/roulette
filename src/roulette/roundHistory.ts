import type { FairnessConfirmationResult, FairnessPreparedDraw, FairnessStartRequest } from '../fairness/contracts';
import type { FairnessCoordinator } from '../fairnessCoordinator';

type Ledger = Pick<FairnessCoordinator, 'prepareUnconstrainedDraw' | 'confirmDraw' | 'cancelDraw'>;
type ActiveDraw =
  | { kind: 'ordinary'; generation: number; drawId: Promise<string | null> }
  | {
      kind: 'fair';
      generation: number;
      drawId: string;
      token: number;
      expectedMembers: readonly string[] | null;
      expectedMarbles: readonly number[] | null;
      expectedEntries: readonly string[] | null;
    };

type Confirmation = FairnessConfirmationResult | null;

/**
 * A physics generation owns at most one history entry. Finish and cancel
 * take ownership synchronously, before external listeners or IDB can yield.
 * Replays never acquire an entry. Ordinary starts don't wait for storage.
 */
export class RoundHistory {
  private current: ActiveDraw | null = null;
  private readonly settling = new Set<Promise<unknown>>();

  constructor(private readonly ledger: Ledger) {}

  get fairGeneration(): number | undefined {
    return this.current?.kind === 'fair' ? this.current.generation : undefined;
  }

  beginOrdinary(generation: number, request: FairnessStartRequest): void {
    const drawId = this.ledger.prepareUnconstrainedDraw(request, { includeEvent: false }).then(
      (draw) => draw?.drawId ?? null,
      () => null
    );
    this.current = { kind: 'ordinary', generation, drawId };
  }

  beginFair(generation: number, draw: FairnessPreparedDraw): void {
    // Keep only the winning rank, never the candidate prefix or event snapshot.
    this.current = {
      kind: 'fair',
      generation,
      drawId: draw.drawId,
      token: draw.operationToken,
      expectedMembers: draw.expectedWinnerParticipantIds?.slice(-1) ?? null,
      expectedMarbles: draw.expectedWinnerMarbleIds?.slice(-1) ?? null,
      expectedEntries: draw.expectedWinnerEntryIds?.slice(-1) ?? null,
    };
  }

  cancel(reason: string, includeOrdinary = true): Promise<void> | null {
    const draw = this.current;
    if (!draw || (!includeOrdinary && draw.kind === 'ordinary')) return null;
    this.current = null;
    if (draw.kind === 'fair') return this.track(this.ledger.cancelDraw(draw.drawId, reason));
    return this.track(draw.drawId.then((id) => (id ? this.ledger.cancelDraw(id, reason) : undefined)));
  }

  finish(generation: number, marbleIds: readonly number[]): Promise<Confirmation> | null {
    const draw = this.current;
    if (!draw || generation !== draw.generation) return null;
    this.current = null;
    if (draw.kind === 'ordinary') {
      const ids = marbleIds.slice();
      return this.track(draw.drawId.then((id) => (id ? this.ledger.confirmDraw(id, ids, null) : null)));
    }
    return this.track(
      this.ledger.confirmDraw(
        draw.drawId,
        marbleIds,
        draw.token,
        draw.expectedMembers,
        draw.expectedMarbles,
        draw.expectedEntries
      )
    );
  }

  /** Delay closing the backing store if a completed ordinary race is still waiting on its draw ID. */
  drain(): Promise<unknown> | null {
    return this.settling.size ? Promise.allSettled(this.settling) : null;
  }

  private track<T>(write: Promise<T>): Promise<T> {
    this.settling.add(write);
    const done = () => this.settling.delete(write);
    void write.then(done, done);
    return write;
  }
}
