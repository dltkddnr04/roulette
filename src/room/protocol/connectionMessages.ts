import { validLinkId } from '../../broadcast/control';
import { isQrAvatar, isWinnerAvatar } from '../../roomAvatar';
import type { RoomClientMessage, RoomHelloMessage } from '../../sharedRoomProtocol';
import { SHARED_ROOM_PROTOCOL_VERSION } from './constants';
import type { MessageDecoders } from './dispatch';
import { isFiniteNumber, isOptional, type RecordLike } from './guards';
import { isValidRequestId, isValidRoomDisplayName, isValidToken } from './values';

type ConnectionMessage = Extract<RoomClientMessage, { type: 'hello' | 'avatar.sync' | 'ping' | 'leave' }>;

function decodeHello(value: RecordLike): RoomHelloMessage | null {
  const {
    protocolVersion,
    role,
    broadcastSession,
    hostToken,
    resumeToken,
    participantId,
    displayName,
    avatar,
    winnerAvatar,
    supportsPhysicsTickCatchUp,
  } = value;
  if (protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION || (role !== 'host' && role !== 'guest')) return null;
  if (broadcastSession !== undefined && (role !== 'host' || !validLinkId(broadcastSession))) return null;
  if (
    !isOptional(hostToken, isValidToken) ||
    !isOptional(resumeToken, isValidToken) ||
    !isOptional(participantId, isValidToken) ||
    !isOptional(displayName, isValidRoomDisplayName)
  )
    return null;
  if (avatar !== undefined && (role !== 'guest' || !displayName || participantId || resumeToken || !isQrAvatar(avatar)))
    return null;
  if (winnerAvatar !== undefined && (!avatar || !isWinnerAvatar(winnerAvatar))) return null;
  if (supportsPhysicsTickCatchUp !== undefined && supportsPhysicsTickCatchUp !== true) return null;
  return {
    type: 'hello',
    protocolVersion,
    role,
    ...(broadcastSession !== undefined && { broadcastSession }),
    ...(hostToken !== undefined && { hostToken }),
    ...(resumeToken !== undefined && { resumeToken }),
    ...(participantId !== undefined && { participantId }),
    ...(displayName !== undefined && { displayName }),
    ...(avatar !== undefined && { avatar }),
    ...(winnerAvatar !== undefined && { winnerAvatar }),
    ...(supportsPhysicsTickCatchUp === true && { supportsPhysicsTickCatchUp }),
  };
}

function decodeAvatarSync(): Extract<ConnectionMessage, { type: 'avatar.sync' }> | null {
  return { type: 'avatar.sync' };
}

function decodePing(value: RecordLike): Extract<ConnectionMessage, { type: 'ping' }> | null {
  if (!isValidRequestId(value.id) || !isFiniteNumber(value.clientSentAt)) return null;
  return { type: 'ping', id: value.id, clientSentAt: value.clientSentAt };
}

function decodeLeave(): Extract<ConnectionMessage, { type: 'leave' }> | null {
  return { type: 'leave' };
}

export const connectionDecoders: MessageDecoders<ConnectionMessage> = {
  hello: decodeHello,
  'avatar.sync': decodeAvatarSync,
  ping: decodePing,
  leave: decodeLeave,
};
