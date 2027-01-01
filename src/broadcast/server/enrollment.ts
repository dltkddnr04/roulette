import {
  type RoomParticipant,
  roomMarbles,
  SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH,
  SHARED_ROOM_MAX_PARTICIPANTS,
} from '../../sharedRoomProtocol';
import { isPlatform, type Platform, platforms } from '../platforms';
import type { BroadcastEntry, EntryAward } from './entries';

// A retired source is valid only for saved rooms. Never use it to authorize an entry.
export type StoredMember = Readonly<
  Omit<RoomParticipant, 'source'> &
    (
      | { source?: undefined; resumeTokenHash: string }
      | { source: Platform | 'soop'; marbles: number; identity: string; chatJoined: boolean; donationCredit?: number }
    )
>;

type Enrollment = {
  participants: StoredMember[];
  nextParticipantOrder: number;
  donationIds: string[];
  chatIds: string[];
};

// A batch only adds viewers. Once a suffix is used its lower numbers are
// all occupied for this batch. Forget the cursor between batches so a
// manual removal immediately frees its name.
function distinctName(entry: BroadcastEntry, taken: Set<string>, cursors: Map<string, number>): string {
  const name = entry.displayName;
  if (!taken.has(name.toLowerCase())) return name;
  // A QR guest or another account with the same nickname must not acquire
  // somebody else's marbles, even when the original account later renames.
  const key = `${entry.source}:${name}`;
  for (let index = cursors.get(key) ?? 1; ; index++) {
    const suffix = ` (${platforms[entry.source].label}${index > 1 ? ` ${index}` : ''})`;
    const prefix = name.slice(0, SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH - suffix.length).replace(/[\ud800-\udbff]$/u, '');
    const candidate = prefix.replace(/\s+$/u, '') + suffix;
    if (!taken.has(candidate.toLowerCase())) {
      cursors.set(key, index + 1);
      return candidate;
    }
  }
}

// Manual adjustments do not consume or replenish the automatic donation
// allowance. Older stored rows implicitly count everything except a chat join.
function donationCredit(member: StoredMember | undefined): number {
  return member?.source ? (member.donationCredit ?? member.marbles - Number(member.chatJoined)) : 0;
}

function recent(ids: string[]): string[] {
  const limit = SHARED_ROOM_MAX_PARTICIPANTS * 2;
  return ids.length > limit ? ids.slice(-limit) : ids;
}

/** Mutates only the current roster. A scheduled replay owns an independent copy. */
export function admitEntries(
  state: Enrollment,
  entries: readonly BroadcastEntry[],
  now: number,
  makeId: () => string,
  awarded?: EntryAward
) {
  const byAccount = new Map<string, number>();
  const taken = new Set<string>();
  const cursors = new Map<string, number>();
  const ids = { chat: state.chatIds, donation: state.donationIds };
  const seen: Partial<Record<BroadcastEntry['kind'], Set<string>>> = {};
  state.participants.forEach((member, index) => {
    if (member.source) byAccount.set(`${member.source}:${member.identity}`, index);
    taken.add(member.displayName.toLowerCase());
  });
  let available = SHARED_ROOM_MAX_PARTICIPANTS - roomMarbles(state.participants);
  let added = 0;
  let skipped = 0;
  let limited = 0;
  for (const [entryIndex, entry] of entries.entries()) {
    if (!isPlatform(entry.source)) {
      skipped++;
      continue;
    }
    const account = `${entry.source}:${entry.identity}`;
    const index = byAccount.get(account);
    const existing = index === undefined ? undefined : state.participants[index];
    const viewer = existing?.source ? existing : undefined;
    const chat = entry.kind === 'chat';
    const receipts = (seen[entry.kind] ??= new Set(ids[entry.kind]));
    if ((chat && viewer?.chatJoined) || receipts.has(entry.eventId)) {
      skipped++;
      continue;
    }
    const earned = donationCredit(viewer);
    const grant = Math.min(available, chat ? 1 : Math.max(0, Math.min(entry.count, entry.cap - earned)));
    if (grant < entry.count) limited++;
    // Remember a valid donation even when the allocation rounds down to zero
    // or a cap is full. A duplicate must not trigger another notice or payout.
    if (chat && !grant) continue;
    receipts.add(entry.eventId);
    ids[entry.kind].push(entry.eventId);
    if (grant === 0) {
      awarded?.(entryIndex, viewer?.displayName ?? entry.displayName, 0);
      continue;
    }
    if (viewer && index !== undefined) {
      state.participants[index] = {
        ...viewer,
        marbles: viewer.marbles + grant,
        chatJoined: chat || viewer.chatJoined,
        ...(viewer.donationCredit !== undefined && !chat && { donationCredit: earned + grant }),
      };
    } else {
      const displayName = distinctName(entry, taken, cursors);
      taken.add(displayName.toLowerCase());
      byAccount.set(account, state.participants.length);
      state.participants.push({
        participantId: makeId(),
        displayName,
        joinedAt: now,
        order: state.nextParticipantOrder++,
        source: entry.source,
        identity: entry.identity,
        marbles: grant,
        chatJoined: chat,
      });
    }
    // Each accepted gift produces one card, even if it also created the viewer.
    if (!chat || !viewer) {
      const name = viewer?.displayName ?? state.participants[state.participants.length - 1].displayName;
      awarded?.(entryIndex, name, grant);
    }
    available -= grant;
    added += grant;
  }
  // Keep a bounded history across manual edits, removals and resets so a
  // delayed duplicate delivery cannot immediately refill the roster.
  state.donationIds = recent(ids.donation);
  state.chatIds = recent(ids.chat);
  return { added, skipped, limited };
}
