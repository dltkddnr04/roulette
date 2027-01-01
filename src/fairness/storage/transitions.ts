import { type FairnessDrawCancelledEvent, type FairnessDrawPreparedEvent, validateFairnessEvent } from '../../fairness';
import { readStoredReservation, sameReservationIdentity, validateReservationEvents } from './records';
import type {
  FairnessInvalidReservationDiscardResult,
  FairnessReservationClaimResult,
  FairnessReservationDiscardResult,
  FairnessReservationIdentity,
  FairnessReservationRecord,
  FairnessReservationTerminalEvent,
} from './types';

type Decision<T> = { result: T; put?: FairnessReservationRecord; remove?: true };

export function discardInvalid(raw: unknown): Decision<FairnessInvalidReservationDiscardResult> {
  if (!raw) return { result: 'missing' };
  try {
    readStoredReservation(raw);
    return { result: 'valid' };
  } catch {
    if (typeof raw === 'object' && raw && (raw as { state?: unknown }).state === 'claimed')
      return { result: 'claimed' };
    return { result: 'discarded', remove: true };
  }
}

export function discardReady(
  raw: unknown,
  expected: FairnessReservationIdentity
): Decision<FairnessReservationDiscardResult> {
  if (!raw) return { result: 'missing' };
  const reservation = readStoredReservation(raw);
  if (!sameReservationIdentity(reservation, expected)) return { result: 'mismatch' };
  if (reservation.state === 'claimed') return { result: 'claimed' };
  return { result: 'discarded', remove: true };
}

export function claim(raw: unknown, expected: FairnessReservationIdentity): Decision<FairnessReservationClaimResult> {
  if (!raw) return { result: 'missing' };
  const reservation = readStoredReservation(raw);
  if (!sameReservationIdentity(reservation, expected)) return { result: 'mismatch' };
  if (reservation.state === 'claimed') return { result: 'already-claimed' };
  return { result: 'claimed', put: { ...reservation, state: 'claimed', claimedAt: Date.now() } };
}

/** Validate event data before opening a transaction, then check ownership inside it. */
export function finalization(
  preparedEvent: FairnessDrawPreparedEvent,
  terminalEvent: FairnessReservationTerminalEvent,
  expected?: FairnessReservationIdentity
) {
  const checked = validateReservationEvents(preparedEvent, terminalEvent);
  return (raw: unknown) => {
    if (!raw) throw new Error('Fairness reservation is missing');
    const reservation = readStoredReservation(raw);
    if (
      reservation.state !== 'claimed' ||
      (expected && !sameReservationIdentity(reservation, expected)) ||
      reservation.drawId !== checked.preparedEvent.drawId ||
      reservation.seed !== checked.preparedEvent.seed
    )
      throw new Error('Fairness reservation claim identity is invalid');
    return { reservation, events: [checked.preparedEvent, checked.terminalEvent] };
  };
}

export function recovery(
  preparedEvent: FairnessDrawPreparedEvent | null,
  terminalEvent: FairnessDrawCancelledEvent,
  expected?: FairnessReservationIdentity
) {
  const terminal = validateFairnessEvent(terminalEvent);
  if (terminal.type !== 'drawCancelled') throw new Error('Fairness recovery event is invalid');
  const prepared = preparedEvent ? validateFairnessEvent(preparedEvent) : null;
  if (prepared && prepared.type !== 'drawPrepared') throw new Error('Fairness recovery prepared event is invalid');
  if (prepared && prepared.drawId !== terminal.drawId) throw new Error('Fairness recovery identity is invalid');
  return (raw: unknown) => {
    if (!raw) throw new Error('Fairness reservation is missing');
    const reservation = readStoredReservation(raw);
    if (
      (expected && !sameReservationIdentity(reservation, expected)) ||
      reservation.drawId !== terminal.drawId ||
      (prepared && reservation.state !== 'claimed') ||
      (prepared && reservation.seed !== prepared.seed)
    )
      throw new Error('Fairness reservation recovery identity is invalid');
    return { reservation, events: prepared ? [prepared, terminal] : [terminal] };
  };
}

/** A delayed terminal cleanup must not delete a different reservation that
 * has since reused this ID, even if it belongs to the same profile. */
export function removeMatching(raw: unknown, expected?: FairnessReservationIdentity): Decision<void> {
  if (raw && (!expected || sameReservationIdentity(readStoredReservation(raw), expected)))
    return { result: undefined, remove: true };
  return { result: undefined };
}
