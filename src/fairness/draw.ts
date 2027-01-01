import {
  type FairnessDrawEntrySnapshot,
  type FairnessDrawPreparedEvent,
  type FairnessMemberSnapshot,
  type FairnessProjection,
  type FairnessWinnerSnapshot,
  STRICT_BALANCE_POLICY_ID,
  STRICT_BALANCE_POLICY_VERSION,
} from '../fairness';
import { mapAssignedMarbles } from '../headlessSimulation';
import { createSeededRandom, type Seed } from '../utils/random';
import { createMarbleOrder } from '../utils/utils';
import type { FairnessStartRequest } from './contracts';
import type { SyncedEntry } from './roster';

export type PreparedDrawDraft = Readonly<
  Omit<FairnessDrawPreparedEvent, 'version' | 'eventId' | 'timestamp' | 'type' | 'drawId'>
>;

export function mapWinnerMarbles(
  winnerMarbleIds: readonly number[],
  entries: readonly FairnessDrawEntrySnapshot[],
  members: readonly FairnessMemberSnapshot[]
): FairnessWinnerSnapshot[] | null {
  const winners: FairnessWinnerSnapshot[] = [];
  const seen = new Set<string>();
  // A strict draw has one winning marble. Only index the full snapshots
  // when doing repeated lookups (multi-winner draws or teams).
  const entryByMarble = winnerMarbleIds.length > 1 ? new Map<number, FairnessDrawEntrySnapshot>() : null;
  if (entryByMarble)
    for (const entry of entries) {
      for (const marbleId of entry.marbleIds) entryByMarble.set(marbleId, entry);
    }
  let memberById: Map<string, FairnessMemberSnapshot> | undefined;
  for (const marbleId of winnerMarbleIds) {
    const entry = entryByMarble
      ? entryByMarble.get(marbleId)
      : entries.find((entry) => entry.marbleIds.includes(marbleId));
    if (!entry) return null;
    if (seen.has(entry.entryId)) continue;
    seen.add(entry.entryId);
    const winnerMembers = [];
    if (entryByMarble || entry.memberIds.length > 1)
      memberById ??= new Map(members.map((member) => [member.participantId, member]));
    for (const participantId of entry.memberIds) {
      const member = memberById
        ? memberById.get(participantId)
        : members.find((member) => member.participantId === participantId);
      if (!member) return null;
      winnerMembers.push({ participantId, displayName: member.displayName });
    }
    winners.push({
      entryId: entry.entryId,
      entryDisplayName: entry.displayName,
      marbleId,
      members: winnerMembers,
    });
  }
  return winners;
}

export function mapMarbleIdsToParticipants(
  seed: Seed,
  participants: readonly Readonly<{ participantId: string; count: number }>[]
): Map<number, string> {
  return mapAssignedMarbles(seed, participants, (row) => row.participantId);
}

export function mapMarbleIdsToEntries(
  seed: Seed,
  entries: readonly Readonly<{ entryId: string; count: number }>[]
): Map<number, string> {
  return mapAssignedMarbles(seed, entries, (row) => row.entryId);
}

export function buildDrawDraft(
  request: FairnessStartRequest,
  seed: Seed,
  syncedInputs: readonly SyncedEntry[],
  totalCount: number,
  fairnessEnabledAtDraw: boolean,
  projection: FairnessProjection,
  createId: (prefix: string) => string
): PreparedDrawDraft {
  const order = createMarbleOrder(totalCount, createSeededRandom(seed));
  let remaining = totalCount;
  const includedIds = new Set<string>();
  const entries: FairnessDrawEntrySnapshot[] = [];
  const memberById = new Map(projection.participants.map((member) => [member.id, member]));
  for (const input of syncedInputs) {
    for (const id of input.memberIds) includedIds.add(id);
    const marbleIds: number[] = [];
    for (let i = 0; i < input.count; i++) marbleIds.push(order[--remaining]);
    entries.push({
      entryId: input.entryId,
      displayName: input.displayName,
      rawInput: input.rawInput,
      memberIds: [...input.memberIds],
      weight: input.weight,
      count: input.count,
      marbleIds,
    });
  }
  if (remaining !== 0) throw new Error('Fairness participant snapshot count does not match the simulation');
  // Preserve the original display order (included first, absent roster
  // members last). Physical inclusion and persistent activity are independent.
  const members: FairnessMemberSnapshot[] = [];
  function append(id: string, included: boolean) {
    const participant = memberById.get(id);
    if (!participant) throw new Error('Fairness participant mapping is unavailable');
    members.push({
      participantId: id,
      displayName: participant.displayName,
      active: participant.active,
      excluded: participant.excluded,
      included,
      effectiveBalance: participant.effectiveBalance,
    });
  }
  for (const id of includedIds) append(id, true);
  for (const { id } of projection.participants) if (!includedIds.has(id)) append(id, false);
  return {
    epochId: projection.currentEpochId ?? createId('epoch'),
    seed,
    mapIndex: request.mapIndex,
    mapTitle: request.stage.title,
    rawParticipantInputs: [...request.participantInputs],
    winnerRange: { ...request.winnerRange },
    skillsEnabled: request.skillsEnabled,
    fairnessEnabledAtDraw,
    policy: {
      id: STRICT_BALANCE_POLICY_ID,
      version: STRICT_BALANCE_POLICY_VERSION,
    },
    members,
    entries,
  };
}

export function verificationFailure(
  winners: readonly FairnessWinnerSnapshot[],
  expectedEntries: readonly string[] | null,
  expectedMembers: readonly string[] | null,
  expectedMarbles: readonly number[] | null,
  verifiedMarble: number | undefined
): string | null {
  if (!winners.length) return 'Fairness could not map the actual winner to a participant';
  if (
    expectedEntries &&
    (expectedEntries.length !== winners.length || expectedEntries.some((id, i) => winners[i].entryId !== id))
  )
    return 'Fairness search verification did not match the actual draw entry';
  if (
    expectedMembers &&
    (expectedMembers.length !== winners.length ||
      expectedMembers.some((id, i) => winners[i].members.length !== 1 || winners[i].members[0].participantId !== id))
  )
    return 'Fairness search verification did not match the actual run';
  // The internally claimed result is authoritative even when a caller
  // omits the optional expectation arrays or mutates a returned copy.
  if (
    (verifiedMarble !== undefined && (winners.length !== 1 || winners[0].marbleId !== verifiedMarble)) ||
    (expectedMarbles &&
      (expectedMarbles.length !== winners.length || expectedMarbles.some((id, i) => winners[i].marbleId !== id)))
  )
    return 'Fairness search verification did not match the actual marble result';
  return null;
}
