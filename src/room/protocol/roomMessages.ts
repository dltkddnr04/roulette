import { MAX_ENTRY_BATCH } from '../../broadcast/platforms';
import { AVATAR_PAGE_SIZE, isRoomAvatar, type RoomAvatar } from '../../roomAvatar';
import type { RoomServerMessage } from '../../sharedRoomProtocol';
import { SHARED_ROOM_MAX_PARTICIPANTS } from './constants';
import type { MessageDecoders } from './dispatch';
import type { RecordLike } from './guards';
import { isFiniteNumber, isRecord, isSafeInteger } from './guards';
import { isValidRoomCode, isValidRoundId, isValidToken, parseParticipants, parseRoomSnapshot } from './values';

type RoomMessage = Extract<RoomServerMessage, { type: 'room.avatars' | 'roster.update' | 'snapshot' | 'joined' }>;

function decodeRoomAvatars(value: RecordLike): Extract<RoomMessage, { type: 'room.avatars' }> | null {
  if (
    !Array.isArray(value.images) ||
    !value.images.length ||
    value.images.length > AVATAR_PAGE_SIZE ||
    (value.more !== undefined && value.more !== true)
  )
    return null;
  const images: RoomAvatar[] = [];
  for (const item of value.images) {
    if (!isRecord(item) || !isValidToken(item.participantId) || !isRoomAvatar(item.image)) return null;
    if (item.winnerRoundId !== undefined) {
      if (!isValidRoundId(item.winnerRoundId) || value.more || value.images.length !== 1) return null;
      images.push({ participantId: item.participantId, image: item.image, winnerRoundId: item.winnerRoundId });
    } else
      images.push({
        participantId: item.participantId,
        image: item.image,
        ...(item.originalAvailable === true && { originalAvailable: true as const }),
      });
  }
  return { type: 'room.avatars', images, ...(value.more && { more: true as const }) };
}

function decodeRosterUpdate(value: RecordLike): Extract<RoomMessage, { type: 'roster.update' }> | null {
  const { roomCode, revision, updatedAt, expiresAt, people, marbles } = value;
  if (
    !isValidRoomCode(roomCode) ||
    !isSafeInteger(revision) ||
    revision < 0 ||
    !isFiniteNumber(updatedAt) ||
    !isFiniteNumber(expiresAt) ||
    !isSafeInteger(people) ||
    people < 1 ||
    !isSafeInteger(marbles) ||
    marbles < people ||
    marbles > SHARED_ROOM_MAX_PARTICIPANTS ||
    !Array.isArray(value.members) ||
    !value.members.length ||
    value.members.length > MAX_ENTRY_BATCH
  )
    return null;
  const members = parseParticipants(value.members);
  return members?.every((member) => member.source !== 'legacy')
    ? { type: 'roster.update', roomCode, revision, updatedAt, expiresAt, people, marbles, members }
    : null;
}

function decodeSnapshot(value: RecordLike): Extract<RoomMessage, { type: 'snapshot' }> | null {
  const snapshot = parseRoomSnapshot(value.snapshot);
  return snapshot ? { type: 'snapshot', snapshot } : null;
}

function decodeJoined(value: RecordLike): Extract<RoomMessage, { type: 'joined' }> | null {
  const snapshot = parseRoomSnapshot(value.snapshot);
  if (!isValidToken(value.participantId) || !isValidToken(value.resumeToken) || !snapshot) return null;
  return { type: 'joined', participantId: value.participantId, resumeToken: value.resumeToken, snapshot };
}

export const roomDecoders: MessageDecoders<RoomMessage> = {
  'room.avatars': decodeRoomAvatars,
  'roster.update': decodeRosterUpdate,
  snapshot: decodeSnapshot,
  joined: decodeJoined,
};
