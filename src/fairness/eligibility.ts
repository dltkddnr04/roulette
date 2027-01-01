import { createSeededRandom, type Seed } from '../utils/random';
import { createMarbleOrder } from '../utils/utils';
import type { FairnessSearchContext } from './context';

export type SearchResult = Readonly<{
  seed: Seed;
  winnerMarbleIds: readonly number[];
  winnerEntryIds: readonly string[];
}>;

/** Consume only scratch storage. Clearing each visited slot checks range
 * and uniqueness without allocating a second membership structure. */
export function consumeFinishOrder(owners: string[], winners: readonly number[]): string[] | null {
  const entries: string[] = [];
  for (const id of winners) {
    if (!Number.isSafeInteger(id) || id < 0 || id >= owners.length || !owners[id]) return null;
    entries.push(owners[id]);
    owners[id] = '';
  }
  return entries;
}

/**
 * The simulation assigns labels in entry order as it pops the shuffled IDs.
 * This inverse lookup reuses two buffers for an entire search. Rejected
 * attempts do not allocate a Map or clone the result stream.
 */
export function createEligibilityCheck(context: FairnessSearchContext) {
  const eligible = new Set(context.eligibleEntryIds);
  const slots: string[] = [];
  for (const row of context.syncedInputs) for (let i = 0; i < row.count; i++) slots.push(row.entryId);
  const order: number[] = [];
  const random = createSeededRandom(0);
  const rank = context.request.winnerRange.end;
  const count = context.totalCount;
  const owners = new Array<string>(count);

  return (seed: Seed, winners: readonly number[]): SearchResult | null => {
    if (winners.length <= rank || winners.length > count) return null;
    const id = winners[rank];
    if (!Number.isSafeInteger(id) || id < 0 || id >= count) return null;
    random.reset(seed);
    createMarbleOrder(count, random, order);
    const selected = slots[count - 1 - order.indexOf(id)];
    if (!eligible.has(selected)) return null;
    if (winners.length === 1) return { seed, winnerMarbleIds: [id], winnerEntryIds: [selected] };

    for (let i = 0; i < count; i++) owners[order[count - 1 - i]] = slots[i];
    const winnerEntryIds = consumeFinishOrder(owners, winners);
    return winnerEntryIds ? { seed, winnerMarbleIds: winners.slice(), winnerEntryIds } : null;
  };
}

export function expectedWinners(context: FairnessSearchContext, result: SearchResult) {
  const rank = context.request.winnerRange.end;
  const entryId = result.winnerEntryIds[rank];
  const marbleId = result.winnerMarbleIds[rank];
  const entry =
    entryId === undefined ? undefined : context.syncedInputs.find((candidate) => candidate.entryId === entryId);
  return {
    expectedWinnerEntryIds: entryId === undefined ? null : [entryId],
    expectedWinnerParticipantIds: entry?.memberIds.length === 1 ? [entry.memberIds[0]] : null,
    expectedWinnerMarbleIds: marbleId === undefined ? null : [marbleId],
  };
}
