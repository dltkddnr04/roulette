import { createSeededRandom } from '../utils/random';
import { createMarbleOrder } from '../utils/utils';
import type { FairnessSearchContext } from './context';
import type { PreparedDrawDraft } from './draw';
import { consumeFinishOrder, type SearchResult } from './eligibility';
import type { FairnessJournal } from './journal';
import { sameStrings } from './roster';

// Call only after the v2 shape and the exact policy key have been checked.
// This validates the persisted snapshot against the physical permutation,
// independently of the stored winner labels. No new simulation is needed.
export function reservationMatchesDraw(
  context: FairnessSearchContext,
  reservation: SearchResult & { draft: PreparedDrawDraft },
  journal: FairnessJournal
): boolean {
  const { draft, seed, winnerEntryIds, winnerMarbleIds } = reservation;
  const { request, syncedInputs } = context;
  if (
    !draft.fairnessEnabledAtDraw ||
    draft.epochId !== journal.projection.currentEpochId ||
    draft.seed !== seed ||
    draft.mapIndex !== request.mapIndex ||
    draft.mapTitle !== request.stage.title ||
    draft.skillsEnabled !== request.skillsEnabled ||
    draft.winnerRange.start !== request.winnerRange.start ||
    draft.winnerRange.end !== request.winnerRange.end ||
    !sameStrings(draft.rawParticipantInputs, request.participantInputs) ||
    draft.entries.length !== syncedInputs.length ||
    draft.members.length !== journal.projection.participants.length
  )
    return false;
  const included = new Set<string>();
  const order = createMarbleOrder(context.totalCount, createSeededRandom(seed));
  const owners = context.mustSearch ? new Array<string>(context.totalCount) : null;
  for (let i = 0; i < syncedInputs.length; i++) {
    const row = syncedInputs[i];
    const entry = draft.entries[i];
    if (
      entry.entryId !== row.entryId ||
      entry.rawInput !== row.rawInput ||
      entry.displayName !== row.displayName ||
      entry.weight !== row.weight ||
      entry.count !== row.count ||
      !sameStrings(entry.memberIds, row.memberIds)
    )
      return false;
    for (const id of row.memberIds) included.add(id);
    for (const marble of entry.marbleIds) {
      if (marble !== order.pop()) return false;
      if (owners) owners[marble] = row.entryId;
    }
  }
  if (order.length || !matchesMembers(journal, draft, included)) return false;
  if (!owners) return winnerEntryIds.length === 0 && winnerMarbleIds.length === 0;
  return matchesFinish(context, owners, winnerMarbleIds, winnerEntryIds);
}

// The scratch owner table already came from the verified physical shuffle.
// Do not advance the seed or build a second permutation for the finish order.
function matchesFinish(
  context: FairnessSearchContext,
  owners: string[],
  ids: readonly number[],
  expected: readonly string[]
): boolean {
  const rank = context.request.winnerRange.end;
  if (ids.length !== expected.length || ids.length <= rank || ids.length > owners.length) return false;
  const actual = consumeFinishOrder(owners, ids);
  return !!actual && context.eligibleEntryIds.includes(actual[rank]) && sameStrings(actual, expected);
}

function matchesMembers(journal: FairnessJournal, draft: PreparedDrawDraft, included: ReadonlySet<string>): boolean {
  return draft.members.every((member) => {
    const participant = journal.participant(member.participantId);
    return (
      participant !== undefined &&
      member.active === participant.active &&
      member.excluded === participant.excluded &&
      member.displayName === participant.displayName &&
      member.effectiveBalance === participant.effectiveBalance &&
      member.included === included.has(participant.id)
    );
  });
}
