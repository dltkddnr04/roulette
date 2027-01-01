import { AVATAR_PAGE_SIZE, type RoomAvatar } from '../../roomAvatar';
import { type RoomParticipant, SHARED_ROOM_MAX_MESSAGE_BYTES } from '../../sharedRoomProtocol';
import type { RoomStorage } from './storage';

const byteBudget = SHARED_ROOM_MAX_MESSAGE_BYTES - 16384;

/** Old rooms can have leftover photos after an interrupted roster change.
 * Sequence numbers locate a row, but only a matching current ID authorizes it. */
export function avatarPage(
  storage: RoomStorage,
  participants: readonly Pick<RoomParticipant, 'order' | 'participantId'>[],
  after: number
) {
  const images: RoomAvatar[] = [];
  let cursor = after;
  let bytes = 0;
  const limit = AVATAR_PAGE_SIZE + 1;
  let members: Map<number, string> | undefined;
  while (participants.length) {
    const rows = storage.readAvatars(cursor, limit);
    if (!rows.length) break;
    members ??= new Map(participants.map((m) => [m.order, m.participantId]));
    for (const row of rows) {
      if (members.get(row.seq) !== row.participantId || row.image.length > byteBudget) {
        cursor = row.seq;
        continue;
      }
      // Inline JPEG data and generated identifiers are ASCII.
      if (images.length === AVATAR_PAGE_SIZE || bytes + row.image.length > byteBudget)
        return { images, more: true, cursor };
      images.push({ participantId: row.participantId, image: row.image });
      bytes += row.image.length;
      cursor = row.seq;
    }
    if (rows.length < limit) break;
  }
  return { images, more: false, cursor };
}
