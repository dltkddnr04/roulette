import type { DiagnosticSink } from './contracts';
import { FairnessCancelledError } from './errors';
import { createBaseEvent } from './events';
import type { FairnessJournal } from './journal';
import type { FairnessDrawCancelledEvent, FairnessDrawPreparedEvent } from './model';
import type { FairnessDrawOwnership } from './ownership';
import { type DurableFairnessReservation, getReservationIdentity } from './reservations';
import type { FairnessEventStore } from './storage/types';

/**
 * Only a lock owner may convert an interrupted claim into history. The
 * records and journal supplied here were reread inside the same lock.
 */
export async function recoverInterruptedDraws(
  ownership: FairnessDrawOwnership,
  reservations: readonly DurableFairnessReservation[],
  journal: FairnessJournal,
  store: FairnessEventStore,
  profile: string,
  now: () => number,
  createId: (prefix: string) => string,
  diagnostic: DiagnosticSink
): Promise<boolean> {
  let changed = false;
  for (const reservation of reservations) {
    if (!ownership.isActive()) throw new FairnessCancelledError();
    const { drawId, reservationId } = reservation;
    const identity = getReservationIdentity(reservation);
    // Two abandoned rows can refer to one draw. The first terminal write
    // resolves both, so subsequent rows can only require conditional cleanup.
    if (journal.hasTerminal(drawId)) {
      await store.removeReservation?.(reservationId, identity);
      continue;
    }
    const prepared: FairnessDrawPreparedEvent | null = journal.prepared(drawId)
      ? null
      : {
          ...reservation.draft,
          ...createBaseEvent('drawPrepared', now, createId),
          drawId,
        };
    const terminal: FairnessDrawCancelledEvent = {
      ...createBaseEvent('drawCancelled', now, createId),
      drawId,
      reason: 'Fairness draw was interrupted before confirmation',
    };
    diagnostic('reservation.interrupted-recovery', {
      reservationId,
      drawId,
      key: reservation.key,
      state: reservation.state,
      preparedEventPersisted: !prepared,
    });
    const events = prepared ? [prepared, terminal] : [terminal];
    if (store.recoverClaimedReservation) {
      journal.assertNewEvents(events);
      await store.recoverClaimedReservation(reservationId, prepared, terminal, identity);
      journal.persisted(events);
    } else {
      await journal.append(store, profile, events);
      await store.removeReservation?.(reservationId, identity);
    }
    changed = true;
  }
  return changed;
}
