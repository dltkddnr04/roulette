import {
  FAIRNESS_MAX_REASON_LENGTH,
  FAIRNESS_SIMULATION_RULESET_VERSION,
  type FairnessDrawCancelledEvent,
  type FairnessDrawPreparedEvent,
} from '../fairness';
import type { FairnessEventStore, FairnessReservationTerminalEvent } from '../fairnessStore';
import type { Seed } from '../utils/random';
import type { FairnessSearchContext } from './context';
import type { FairnessConfirmationResult, FairnessPreparedDraw } from './contracts';
import { mapWinnerMarbles, type PreparedDrawDraft, verificationFailure } from './draw';
import type { DurableFairnessSession } from './durableSession';
import { expectedWinners } from './eligibility';
import {
  DEFAULT_RECENT_ERROR,
  FairnessCancelledError,
  FairnessStaleStateError,
  FairnessStateBusyError,
  isCancellationError,
} from './errors';
import { createBaseEvent, preparedResult } from './events';
import type { FairnessDrawOwnership } from './ownership';
import { type DurableFairnessReservation, getReservationIdentity } from './reservations';
import type { SearchCandidate } from './searchCache';
import { settleClaim, strictPolicyStillCurrent } from './settlement';
import { shareRoster } from './snapshots';

function historyReason(value: string): string {
  const reason = value.slice(0, FAIRNESS_MAX_REASON_LENGTH);
  return reason.trim() ? reason : DEFAULT_RECENT_ERROR;
}

type Finish = {
  drawId: string;
  validAtFinish: boolean;
  winnerMarbleIds: readonly number[];
  expectedWinnerParticipantIds: readonly string[] | null;
  expectedWinnerMarbleIds: readonly number[] | null;
  expectedWinnerEntryIds: readonly string[] | null;
};

/**
 * Persist search results, claim one ready reservation, then settle the claim
 * exactly once. Search jobs and UI preferences are deliberately outside this
 * boundary. A caller provides a freshness check for each async handoff.
 */
export class DrawTransactions {
  constructor(
    private readonly session: DurableFairnessSession,
    private readonly assertFresh: (context: FairnessSearchContext, token?: number) => void,
    private readonly onConfirmed: () => void
  ) {}

  materialize(drawId: string, draft: PreparedDrawDraft): FairnessDrawPreparedEvent {
    const { draws } = this.session.history.projection;
    return shareRoster(draws[draws.length - 1], {
      ...draft,
      ...createBaseEvent('drawPrepared', this.session.now, this.session.createId),
      drawId,
    });
  }

  find(
    context: FairnessSearchContext,
    requestedSeed: Seed,
    allowPersistedSeed = false
  ): DurableFairnessReservation | null {
    if (!this.session.reservations.canClaim) return null;
    return this.session.reservations.find(context, this.session.history, requestedSeed, allowPersistedSeed);
  }

  private async refreshForWrite(ownership: FairnessDrawOwnership) {
    if (await this.session.refreshHistory()) throw new FairnessStaleStateError();
    const records = await this.session.recover(ownership);
    if (this.session.foreignActiveDraw) throw new FairnessStateBusyError();
    return records;
  }

  async reserve(context: FairnessSearchContext, result: SearchCandidate): Promise<DurableFairnessReservation | null> {
    const reserve = this.session.store.reserve;
    if (!reserve || !this.session.reservations.canClaim) return null;
    this.assertFresh(context);

    const existing = this.find(context, result.seed);
    if (existing) return existing;
    return this.session.reservations.coalesceWrite(context, result.seed, () =>
      this.writeReservation(context, result, reserve)
    );
  }

  private writeReservation(
    context: FairnessSearchContext,
    result: SearchCandidate,
    reserve: NonNullable<FairnessEventStore['reserve']>
  ): Promise<DurableFairnessReservation> {
    // A strict fast-path reservation is tied to the physical seed of this
    // logical round. If that seed changed (for example after an explicit
    // Shuffle), remove the older same-policy reservation instead of leaving
    // two physical rounds eligible for a later claim.
    if (!context.mustSearch) this.session.reservations.discardOtherSeeds(context, result.seed);

    const reservation: DurableFairnessReservation = {
      profileId: this.session.directory.activeId,
      reservationId: this.session.createId('reservation'),
      drawId: this.session.createId('draw'),
      key: context.key,
      seed: result.seed,
      winnerMarbleIds: [...result.winnerMarbleIds],
      winnerEntryIds: [...result.winnerEntryIds],
      rulesetVersion: FAIRNESS_SIMULATION_RULESET_VERSION,
      state: 'ready',
      draft: result.draft,
    };
    const details = {
      generation: context.generation,
      key: context.key,
      seed: result.seed,
      reservationId: reservation.reservationId,
    };
    this.session.diagnostic('reservation.start', details);
    // Speculative writes share the same origin lock as interactive edits.
    // Serialize just the write, keeping the potentially long search outside
    // the queue. An edit can supersede this plan while it waits for its turn.
    return this.session.run(async () => {
      this.assertFresh(context);
      const ownership = await this.session.acquire('reservation-write', details);
      if (!ownership) throw new FairnessCancelledError();
      try {
        const records = await this.refreshForWrite(ownership);
        this.assertFresh(context);
        const persisted = this.session.reservations.selectForWrite(records, context, this.session.history, result.seed);
        this.assertFresh(context);
        if (persisted) return persisted;
        if (this.session.history.draw(reservation.drawId) || records.some((row) => row.drawId === reservation.drawId))
          throw new Error('Fairness draw ID already exists');
        await reserve.call(this.session.store, reservation);
      } catch (error) {
        if (!isCancellationError(error)) this.session.markUnavailable(error);
        throw error;
      } finally {
        await this.session.release(ownership, 'reservation-write', {
          generation: context.generation,
          key: context.key,
          reservationId: reservation.reservationId,
        });
      }
      try {
        this.assertFresh(context);
      } catch (error) {
        this.session.reservations.discard(reservation);
        throw error;
      }
      this.session.reservations.remember(reservation);
      // Reservation state is private to the control plane, so publish it to
      // peers without emitting a same-document public state refresh. It does
      // not advance the event-log history stamp.
      this.session.notifications.publish();
      this.session.diagnostic('reservation.ready', details);
      return reservation;
    });
  }

  private async cancelBeforeStart(
    context: FairnessSearchContext,
    reservation: DurableFairnessReservation
  ): Promise<void> {
    const { drawId, reservationId, seed } = reservation;
    try {
      const prepared =
        this.session.reservations.claimed.get(drawId)?.event ?? this.materialize(drawId, reservation.draft);
      const terminal: FairnessDrawCancelledEvent = {
        ...createBaseEvent('drawCancelled', this.session.now, this.session.createId),
        drawId,
        reason: 'Fairness draw was cancelled before start',
      };
      const events = this.session.reservations.claimed.has(drawId) ? [terminal] : [prepared, terminal];
      this.session.history.assertNewEvents(events);
      const revision = await settleClaim(this.session.store, getReservationIdentity(reservation), prepared, terminal);
      this.session.persisted(events, revision);
      this.session.diagnostic('reservation.cancelled-before-start', {
        generation: context.generation,
        key: context.key,
        seed,
        reservationId,
      });
    } catch (error) {
      // Leave the durable claim for the next owner's interrupted-draw recovery.
      const claim = this.session.reservations.claimed.get(drawId);
      if (claim) this.session.history.abandonClaim(claim.event);
      this.session.markUnavailable(error);
    } finally {
      this.session.reservations.claimed.delete(drawId);
    }
  }

  claim(
    { context, reservation }: { context: FairnessSearchContext; reservation: DurableFairnessReservation },
    token: number,
    includeEvent: boolean
  ): Promise<FairnessPreparedDraw> {
    const claim = this.session.store.claimReservation;
    if (!claim) return Promise.reject(new FairnessCancelledError());
    const { generation, key } = context;
    const { reservationId, seed } = reservation;
    const details = { generation, key, reservationId, seed };
    return this.session.run(async () => {
      this.assertFresh(context, token);
      if (this.session.reservations.ownsDraw) throw new FairnessStateBusyError();
      const ownership = await this.session.acquire('start', details);
      if (!ownership) throw new FairnessCancelledError();

      // The lock belongs to this operation until it is handed to a complete,
      // live draw. Every earlier exit releases it, even if cleanup fails.
      let transferred = false;
      let phase = 'freshness-failed';
      try {
        await this.refreshForWrite(ownership);
        this.assertFresh(context, token);
        phase = 'claim-failed';
        const status = await claim.call(this.session.store, reservationId, getReservationIdentity(reservation));
        this.session.reservations.remove(reservationId);
        if (status !== 'claimed') {
          phase = 'claim-conflict';
          this.session.diagnostic('reservation.claim-conflict', { ...details, status });
          throw new FairnessCancelledError();
        }
        phase = 'cancel-before-start';
        this.session.notifications.publish();
        const prepared = this.claimDurableReservation(context, reservation, token, includeEvent, ownership);
        transferred = true;
        return prepared;
      } catch (error) {
        if (phase === 'cancel-before-start') await this.cancelBeforeStart(context, reservation);
        else if (phase === 'claim-failed' && !isCancellationError(error)) this.session.markUnavailable(error);
        throw error;
      } finally {
        if (!transferred) await this.session.release(ownership, phase, details);
      }
    });
  }

  private claimDurableReservation(
    context: FairnessSearchContext,
    reservation: DurableFairnessReservation,
    token: number,
    includeEvent: boolean,
    ownership: FairnessDrawOwnership
  ): FairnessPreparedDraw {
    this.assertFresh(context, token);
    const event = this.materialize(reservation.drawId, reservation.draft);
    // The draft is owned by the session and never exposed. Keep the event object
    // as the in-memory history record and only clone the public return value;
    // this removes a second full snapshot copy from the prepared Start path.
    this.session.history.claim(event);
    this.session.history.bindWinner(event.drawId, reservation.winnerMarbleIds[context.request.winnerRange.end]);
    this.session.reservations.claimed.set(event.drawId, {
      reservationId: reservation.reservationId,
      identity: getReservationIdentity(reservation),
      event,
      ownership,
    });
    this.session.diagnostic('reservation.claim', {
      generation: context.generation,
      key: context.key,
      seed: reservation.seed,
      reservationId: reservation.reservationId,
    });
    return preparedResult(
      event,
      {
        key: context.key,
        generation: context.generation,
        reservationId: reservation.reservationId,
        ...expectedWinners(context, reservation),
        operationToken: token,
      },
      includeEvent
    );
  }

  async appendStrict(
    context: FairnessSearchContext,
    token: number,
    event: FairnessDrawPreparedEvent,
    verifiedMarble: number | undefined
  ): Promise<void> {
    // Search runs outside the origin lock. Re-check both the durable history
    // and the search generation after acquiring it, immediately before the
    // prepared event is written, so a stale tab cannot publish a draw based on
    // an obsolete projection.
    await this.session.mutate('draw-prepared', async () => {
      this.assertFresh(context, token);
      await this.session.append(event);
      this.session.history.bindWinner(event.drawId, verifiedMarble);
    });
  }

  confirm(finish: Finish): Promise<FairnessConfirmationResult> {
    const {
      drawId,
      validAtFinish,
      winnerMarbleIds,
      expectedWinnerEntryIds,
      expectedWinnerParticipantIds,
      expectedWinnerMarbleIds,
    } = finish;
    return this.session.run(async () => {
      await this.session.ensureLoaded();
      if (!this.session.available && !this.session.history.ownsPreparation(drawId))
        return { confirmed: false, reason: this.session.error ?? DEFAULT_RECENT_ERROR };
      const draw = this.session.history.draw(drawId);
      if (!draw || draw.status !== 'prepared') return { confirmed: false, reason: 'Fairness draw is not prepared' };
      if (draw.fairnessEnabledAtDraw && !this.session.history.ownsPreparation(drawId)) {
        // A persisted strict event alone does not prove which physical
        // marble passed the search. Another tab must not invent the proof.
        return { confirmed: false, reason: 'Fairness result belongs to a different draw session' };
      }
      if (!validAtFinish) {
        await this.finalizeDraw(drawId, () => ({
          ...createBaseEvent('drawCancelled', this.session.now, this.session.createId),
          drawId,
          reason: 'Fairness draw was cancelled before confirmation',
        }));
        return { confirmed: false, reason: 'Fairness draw was cancelled' };
      }

      const winners =
        draw.fairnessEnabledAtDraw && winnerMarbleIds.length !== 1
          ? []
          : (mapWinnerMarbles(winnerMarbleIds, draw.entries, draw.members) ?? []);
      const reason = verificationFailure(
        winners,
        expectedWinnerEntryIds,
        expectedWinnerParticipantIds,
        expectedWinnerMarbleIds,
        this.session.history.verifiedMarble(drawId)
      );
      if (reason) {
        await this.finalizeDraw(drawId, () => ({
          ...createBaseEvent('drawFailed', this.session.now, this.session.createId),
          drawId,
          reason,
        }));
        return { confirmed: false, reason };
      }
      const committed = await this.finalizeDraw(drawId, () => ({
        ...createBaseEvent('drawConfirmed', this.session.now, this.session.createId),
        drawId,
        winners,
      }));
      if (!committed) return { confirmed: false, reason: 'Fairness draw is no longer prepared' };
      this.onConfirmed();
      return { confirmed: true };
    });
  }

  async cancel(drawId: string, reason: string): Promise<void> {
    await this.session.run(async () => {
      await this.session.ensureLoaded();
      if (!this.session.available && !this.session.history.ownsPreparation(drawId)) return;
      const draw = this.session.history.draw(drawId);
      if (!draw || draw.status !== 'prepared') return;
      await this.finalizeDraw(drawId, () => ({
        ...createBaseEvent('drawCancelled', this.session.now, this.session.createId),
        drawId,
        reason: historyReason(reason),
      }));
    });
  }

  /** The matching terminal transaction is the only commit point for a claim. */
  private async finalizeDraw(drawId: string, terminal: () => FairnessReservationTerminalEvent): Promise<boolean> {
    const claim = this.session.reservations.claimed.get(drawId);
    if (!claim) return this.finalizeUnclaimedDraw(drawId, terminal());
    const details = { drawId, reservationId: claim.reservationId };
    let committed = false;
    this.session.diagnostic('draw.finalize.start', details);
    try {
      const event = terminal();
      this.session.history.assertNewEvents([event]);
      const revision = await settleClaim(this.session.store, claim.identity, claim.event, event);
      this.session.persisted([event], revision);
      committed = true;
      this.session.diagnostic('draw.finalize.ready', details);
      return true;
    } catch (error) {
      this.session.history.abandonClaim(claim.event);
      this.session.markUnavailable(error);
      throw error;
    } finally {
      this.session.reservations.claimed.delete(drawId);
      await this.session.release(claim.ownership, committed ? 'finalize' : 'finalize-failed', details);
    }
  }

  private async finalizeUnclaimedDraw(drawId: string, terminal: FairnessReservationTerminalEvent): Promise<boolean> {
    const prepared = this.session.history.prepared(drawId);
    if (!prepared) return false;
    const ownership = await this.session.acquire('draw-finalize', { drawId });
    if (!ownership) throw new FairnessStateBusyError();
    try {
      this.session.diagnostic('draw.finalize.start', { drawId });
      await this.session.refreshHistory();
      if (!this.session.history.canSettle(drawId, prepared)) return false;
      if (
        terminal.type === 'drawConfirmed' &&
        prepared.fairnessEnabledAtDraw &&
        !strictPolicyStillCurrent(prepared, this.session.history.projection)
      ) {
        await this.session.appendTerminal({
          ...createBaseEvent('drawCancelled', this.session.now, this.session.createId),
          drawId,
          reason: 'Fairness policy changed during the draw',
        });
        return false;
      }
      await this.session.appendTerminal(terminal);
      this.session.diagnostic('draw.finalize.ready', { drawId });
      return true;
    } finally {
      await this.session.release(ownership, 'finalize', { drawId });
    }
  }

  // A failed search has no claim. Record it only if its policy and roster
  // are still current under the lock. In particular, a peer may have cleared
  // or replaced the profile while the simulation was running.
  async recordFailure(
    context: FairnessSearchContext,
    token: number,
    prepared: FairnessDrawPreparedEvent,
    reason: string
  ): Promise<void> {
    if (!this.session.available) return;
    await this.session.mutate('draw-failure', async () => {
      this.assertFresh(context, token);
      const { drawId } = prepared;
      const history = this.session.history;
      const draw = history.draw(drawId);
      // A matching string alone cannot give this failure ownership of
      // another draw. Only the same local append may need just a terminal.
      if (draw && (draw.status !== 'prepared' || !history.events.includes(prepared))) return;
      const failed: FairnessReservationTerminalEvent = {
        ...createBaseEvent('drawFailed', this.session.now, this.session.createId),
        drawId,
        reason: historyReason(reason),
      };
      await this.session.appendAll(draw ? [failed] : [prepared, failed]);
    });
  }
}
