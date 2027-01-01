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

function distinctName(entry: BroadcastEntry, taken: Set<string>): string {
  const name = entry.displayName;
  if (!taken.has(name.toLowerCase())) return name;
  // A QR guest or another account with the same nickname must not acquire
  // somebody else's marbles, even when the original account later renames.
  for (let index = 1; ; index++) {
    const suffix = ` (${platforms[entry.source].label}${index > 1 ? ` ${index}` : ''})`;
    const prefix = name.slice(0, SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH - suffix.length).replace(/[\ud800-\udbff]$/u, '');
    const candidate = prefix.replace(/\s+$/u, '') + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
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
  const receipts = new Set(state.donationIds);
  const chats = new Set(state.chatIds);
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
    if (chat ? viewer?.chatJoined || chats.has(entry.eventId) : receipts.has(entry.eventId)) {
      skipped++;
      continue;
    }
    // Manual adjustments change the visible count without consuming or
    // replenishing the viewer's automatic donation allowance.
    const earned = viewer?.donationCredit ?? (viewer?.marbles ?? 0) - (viewer?.chatJoined ? 1 : 0);
    const grant = Math.min(available, chat ? 1 : Math.max(0, Math.min(entry.count, entry.cap - earned)));
    if (grant < entry.count) limited++;
    // Remember a valid donation even when the allocation rounds down to zero
    // or a cap is full. A duplicate must not trigger another notice or payout.
    if (!chat) {
      receipts.add(entry.eventId);
      state.donationIds.push(entry.eventId);
    }
    if (grant === 0) {
      if (!chat) awarded?.(entryIndex, viewer?.displayName ?? entry.displayName, 0);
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
      const displayName = distinctName(entry, taken);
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
    if (chat) {
      chats.add(entry.eventId);
      state.chatIds.push(entry.eventId);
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
  if (state.donationIds.length > SHARED_ROOM_MAX_PARTICIPANTS * 2) {
    state.donationIds = state.donationIds.slice(-SHARED_ROOM_MAX_PARTICIPANTS * 2);
  }
  if (state.chatIds.length > SHARED_ROOM_MAX_PARTICIPANTS * 2) {
    state.chatIds = state.chatIds.slice(-SHARED_ROOM_MAX_PARTICIPANTS * 2);
  }
  return { added, skipped, limited };
}
