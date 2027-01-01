import type { FairnessDrawEntrySnapshot, FairnessDrawPreparedEvent, FairnessMemberSnapshot } from './model';
import { sameStrings } from './roster';

type Roster = Pick<FairnessDrawPreparedEvent, 'members' | 'entries' | 'rawParticipantInputs'>;

// Only the immediately preceding immutable snapshot is considered. Never
// index every historical name or permutation in a second long-lived cache.
function shareRows<T>(before: readonly T[], next: readonly T[], compare: (a: T, b: T) => T): readonly T[] {
  if (before === next || before.length !== next.length) return next;
  let rows: T[] | undefined;
  for (let i = 0; i < next.length; i++) {
    const item = compare(before[i], next[i]);
    if (!rows && item !== before[i]) rows = before.slice(0, i);
    rows?.push(item);
  }
  return rows ?? before;
}

function member(before: FairnessMemberSnapshot, next: FairnessMemberSnapshot) {
  return before.participantId === next.participantId &&
    before.displayName === next.displayName &&
    before.active === next.active &&
    before.excluded === next.excluded &&
    before.included === next.included &&
    before.effectiveBalance === next.effectiveBalance
    ? before
    : next;
}

function entry(before: FairnessDrawEntrySnapshot, next: FairnessDrawEntrySnapshot) {
  if (
    before.entryId !== next.entryId ||
    before.weight !== next.weight ||
    before.count !== next.count ||
    before.displayName !== next.displayName ||
    before.rawInput !== next.rawInput ||
    !sameStrings(before.memberIds, next.memberIds)
  )
    return next;
  // The team usually stays the same while the physical permutation changes.
  if (before.marbleIds.length === next.marbleIds.length && before.marbleIds.every((id, i) => id === next.marbleIds[i]))
    return before;
  return { ...before, marbleIds: next.marbleIds };
}

/** Private journal boundary. Public state, exports and store reads stay detached. */
export function shareRoster(before: Roster | undefined, next: FairnessDrawPreparedEvent): FairnessDrawPreparedEvent {
  if (!before) return next;
  return {
    ...next,
    rawParticipantInputs: sameStrings(before.rawParticipantInputs, next.rawParticipantInputs)
      ? before.rawParticipantInputs
      : next.rawParticipantInputs,
    members: shareRows(before.members, next.members, member),
    entries: shareRows(before.entries, next.entries, entry),
  };
}
