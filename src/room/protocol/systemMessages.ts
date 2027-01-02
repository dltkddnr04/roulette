import { parseNotice, type StreamActivity, validLinkId } from '../../broadcast/control';
import { isPlatform, MAX_ENTRY_BATCH, platformIds } from '../../broadcast/platforms';
import type { RoomErrorMessage, RoomServerMessage } from '../../sharedRoomProtocol';
import { SHARED_ROOM_MAX_PARTICIPANTS } from './constants';
import type { MessageDecoders } from './dispatch';
import type { RecordLike } from './guards';
import { isBoundedString, isFiniteNumber, isRecord, isSafeInteger } from './guards';
import { isValidRequestId, isValidRoomDisplayName, parseRequestId, parseRoomSnapshot } from './values';

type SystemMessage = Extract<
  RoomServerMessage,
  {
    type:
      | 'broadcast.direct'
      | 'broadcast.status'
      | 'broadcast.warning'
      | 'broadcast.activity'
      | 'room.closed'
      | 'pong'
      | 'error'
      | 'connection';
  }
>;

function decodeBroadcastStatus(value: RecordLike): Extract<SystemMessage, { type: 'broadcast.status' }> | null {
  const notice = parseNotice(value);
  return notice?.type === 'broadcast.status' ? notice : null;
}

function decodeBroadcastWarning(value: RecordLike): Extract<SystemMessage, { type: 'broadcast.warning' }> | null {
  const notice = parseNotice(value);
  return notice?.type === 'broadcast.warning' ? notice : null;
}

function decodeBroadcastActivity(value: RecordLike): Extract<SystemMessage, { type: 'broadcast.activity' }> | null {
  if (!Array.isArray(value.items) || !value.items.length || value.items.length > MAX_ENTRY_BATCH) return null;
  const items: StreamActivity[] = [];
  for (const item of value.items) {
    if (!isRecord(item) || !isPlatform(item.source) || !isValidRoomDisplayName(item.displayName)) return null;
    const { kind, source, displayName, amount, marbles } = item;
    if (kind === 'join') items.push({ kind, source, displayName });
    else if (
      kind === 'donation' &&
      isSafeInteger(amount) &&
      amount > 0 &&
      isSafeInteger(marbles) &&
      marbles >= 0 &&
      marbles <= SHARED_ROOM_MAX_PARTICIPANTS
    )
      items.push({ kind, source, displayName, amount, marbles });
    else return null;
  }
  return { type: 'broadcast.activity', items };
}

function decodeRoomClosed(value: RecordLike): Extract<SystemMessage, { type: 'room.closed' }> | null {
  const snapshot = parseRoomSnapshot(value.snapshot);
  if (!isBoundedString(value.reason, 256) || !snapshot) return null;
  return { type: 'room.closed', reason: value.reason, snapshot };
}

function decodePong(value: RecordLike): Extract<SystemMessage, { type: 'pong' }> | null {
  if (!isValidRequestId(value.id) || !isFiniteNumber(value.clientSentAt) || !isFiniteNumber(value.serverTime)) {
    return null;
  }
  const { streamIds, auxiliaryIds } = value;
  if (
    streamIds !== undefined &&
    (!Array.isArray(streamIds) || streamIds.length > platformIds.length || !streamIds.every(validLinkId))
  )
    return null;
  if (
    auxiliaryIds !== undefined &&
    (!Array.isArray(streamIds) ||
      !Array.isArray(auxiliaryIds) ||
      auxiliaryIds.length > platformIds.length ||
      !auxiliaryIds.every((id) => streamIds.includes(id)))
  )
    return null;
  return {
    type: 'pong',
    ...(auxiliaryIds && { auxiliaryIds }),
    id: value.id,
    clientSentAt: value.clientSentAt,
    serverTime: value.serverTime,
    ...(streamIds && { streamIds }),
  };
}

function decodeError(value: RecordLike): Extract<SystemMessage, { type: 'error' }> | null {
  const requestId = parseRequestId(value.requestId);
  if (requestId === null || !isBoundedString(value.code, 96) || !isBoundedString(value.message, 512)) {
    return null;
  }
  return {
    type: 'error',
    code: value.code,
    message: value.message,
    ...(requestId !== undefined ? { requestId } : {}),
  } satisfies RoomErrorMessage;
}

function decodeConnection(value: RecordLike): Extract<SystemMessage, { type: 'connection' }> | null {
  if (value.status !== 'open' && value.status !== 'closed') return null;
  return { type: 'connection', status: value.status };
}

export const systemDecoders: MessageDecoders<SystemMessage> = {
  'broadcast.direct': (value) => {
    const notice = parseNotice(value);
    return notice?.type === 'broadcast.direct' ? notice : null;
  },
  'broadcast.status': decodeBroadcastStatus,
  'broadcast.warning': decodeBroadcastWarning,
  'broadcast.activity': decodeBroadcastActivity,
  'room.closed': decodeRoomClosed,
  pong: decodePong,
  error: decodeError,
  connection: decodeConnection,
};
