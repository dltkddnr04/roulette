import type { FairnessProjection } from '../fairness';
import { createSeededRandom } from '../utils/random';
import { createMarbleOrder } from '../utils/utils';
import type { FairnessSearchContext } from './context';
import type { PreparedDrawDraft } from './draw';
import { createEligibilityCheck, type SearchResult } from './eligibility';
import { sameStrings } from './roster';

// Call only after the v2 shape and the exact policy key have been checked.
// This validates the persisted snapshot against the physical permutation,
// independently of the stored winner labels. No new simulation is needed.
export function reservationMatchesDraw(
  context: FairnessSearchContext,
  reservation: SearchResult & { draft: PreparedDrawDraft },
  projection: FairnessProjection
): boolean {
  const { draft, seed, winnerEntryIds, winnerMarbleIds } = reservation;
  const { request, syncedInputs } = context;
  if (
    !draft.fairnessEnabledAtDraw ||
    draft.epochId !== projection.currentEpochId ||
    draft.seed !== seed ||
    draft.mapIndex !== request.mapIndex ||
    draft.mapTitle !== request.stage.title ||
    draft.skillsEnabled !== request.skillsEnabled ||
    draft.winnerRange.start !== request.winnerRange.start ||
    draft.winnerRange.end !== request.winnerRange.end ||
    !sameStrings(draft.rawParticipantInputs, request.participantInputs) ||
    draft.entries.length !== syncedInputs.length ||
    draft.members.length !== projection.participants.length
  )
    return false;
  const included = new Set<string>();
  const order = createMarbleOrder(context.totalCount, createSeededRandom(seed));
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
    for (const marble of entry.marbleIds) if (marble !== order.pop()) return false;
  }
  if (order.length || !matchesMembers(projection, draft, included)) return false;
  if (!context.mustSearch) return winnerEntryIds.length === 0 && winnerMarbleIds.length === 0;
  const verified = createEligibilityCheck(context)(seed, winnerMarbleIds);
  return !!verified && sameStrings(verified.winnerEntryIds, winnerEntryIds);
}

function matchesMembers(
  projection: FairnessProjection,
  draft: PreparedDrawDraft,
  included: ReadonlySet<string>
): boolean {
  const byId = new Map(projection.participants.map((member) => [member.id, member]));
  return draft.members.every((member) => {
    const participant = byId.get(member.participantId);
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
