import type { FairnessDrawPreparedEvent, FairnessProjectedDraw, FairnessProjection } from './model';
import type {
  FairnessEventStore,
  FairnessReservationIdentity,
  FairnessReservationTerminalEvent,
} from './storage/types';

/**
 * Persist the prepared and terminal events once. Built-in stores delete the
 * matching claim in the same transaction. Legacy stores may only support
 * append, so return the number of revisions advanced by their writes.
 */
export async function settleClaim(
  store: FairnessEventStore,
  identity: FairnessReservationIdentity,
  prepared: FairnessDrawPreparedEvent,
  terminal: FairnessReservationTerminalEvent
): Promise<number> {
  const { reservationId, profileId } = identity;
  if (store.finalizeReservation) {
    await store.finalizeReservation(reservationId, prepared, terminal, identity);
    return 1;
  }
  if (terminal.type === 'drawCancelled' && store.recoverClaimedReservation) {
    await store.recoverClaimedReservation(reservationId, prepared, terminal, identity);
    return 1;
  }
  let revisions = 1;
  if (store.appendMany) await store.appendMany([prepared, terminal], profileId);
  else {
    await store.append(prepared, profileId);
    await store.append(terminal, profileId);
    revisions++;
  }
  await store.removeReservation?.(reservationId, identity);
  return revisions;
}

/**
 * Ordinary draws need not hold an origin lock during the race. A peer edit
 * may rehydrate the same immutable snapshot, but must never substitute a
 * different roster or seed under its ID. Compare data only on a reload.
 */
export function matchesPreparation(
  before: FairnessProjectedDraw | undefined,
  current: FairnessProjectedDraw | undefined
): boolean {
  return (
    !!before &&
    !!current &&
    current.status === 'prepared' &&
    (before === current || JSON.stringify(before) === JSON.stringify(current))
  );
}

/** An event-only store has no claim spanning the race. Its earlier strict
 * choice is valid only while the participating balances and eligibility
 * still match the snapshot. Ordinary races always use their recorded roster. */
export function strictPolicyStillCurrent(draw: FairnessProjectedDraw, current: FairnessProjection): boolean {
  if (draw.epochId !== current.currentEpochId) return false;
  const participants = new Map(current.participants.map((member) => [member.id, member]));
  for (const snapshot of draw.members) {
    if (!snapshot.included) continue;
    const member = participants.get(snapshot.participantId);
    if (
      !member ||
      member.active !== snapshot.active ||
      member.excluded !== snapshot.excluded ||
      member.effectiveBalance !== snapshot.effectiveBalance
    )
      return false;
  }
  return true;
}
