import { FAIRNESS_DATA_VERSION, type FairnessDrawPreparedEvent, type FairnessEvent } from '../fairness';
import type { FairnessPreparedDraw } from './contracts';
import { clone } from './storage/records';

export function createBaseEvent<T extends FairnessEvent['type']>(
  type: T,
  now: () => number,
  createId: (prefix: string) => string
): Pick<FairnessEvent, 'version' | 'eventId' | 'timestamp' | 'type'> & { type: T } {
  return {
    version: FAIRNESS_DATA_VERSION,
    eventId: createId('event'),
    timestamp: now(),
    type,
  } as Pick<FairnessEvent, 'version' | 'eventId' | 'timestamp' | 'type'> & { type: T };
}

/** Even on the no-copy start path a caller must never receive a reference
 * to the journal's roster or claim. Only pay for a public copy on access. */
export function preparedResult(
  event: FairnessDrawPreparedEvent,
  metadata: Omit<FairnessPreparedDraw, 'event' | 'drawId' | 'seed'>,
  includeEvent: boolean
): FairnessPreparedDraw {
  const draw = { drawId: event.drawId, seed: event.seed, ...metadata };
  if (includeEvent) return { ...draw, event: clone(event) };
  let detached: FairnessDrawPreparedEvent | undefined;
  return {
    ...draw,
    get event() {
      return (detached ??= clone(event));
    },
  };
}
