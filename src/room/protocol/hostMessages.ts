import { parseControl } from '../../broadcast/control';
import type {
  RoomClientMessage,
  RoomHostResultMessage,
  RoomRosterAction,
  RoomViewerEdit,
} from '../../sharedRoomProtocol';
import { SHARED_ROOM_MAX_PARTICIPANTS } from './constants';
import type { MessageDecoders } from './dispatch';
import { isIntegerInRange, isRecord, type RecordLike } from './guards';
import { parsePhysicsSample } from './physicsSample';
import {
  isRoomMode,
  isValidRequestId,
  isValidRoundId,
  isValidToken,
  parseRequestId,
  parseWinners,
  validateRoomReplay,
  validateSharedPlaybackPatch,
  validateSharedPlaybackState,
} from './values';

type HostMessage = Extract<
  RoomClientMessage,
  {
    type:
      | 'host.prepare'
      | 'host.release'
      | 'host.roster'
      | 'host.broadcast'
      | 'host.schedule'
      | 'host.playback-control'
      | 'host.result'
      | 'host.cancel'
      | 'host.close'
      | 'guest.sync-request'
      | 'host.sync-response';
  }
>;

function decodeHostRequest<T extends 'host.prepare' | 'host.release'>(
  type: T,
  value: RecordLike
): { type: T; requestId: string } | null {
  return isValidRequestId(value.requestId) ? { type, requestId: value.requestId } : null;
}

function parseViewerEdit(value: RecordLike): RoomViewerEdit | null {
  const { participantId, expected, marbles } = value;
  if (
    value.type !== 'edit-broadcast' ||
    !isValidToken(participantId) ||
    !isIntegerInRange(expected, 1, SHARED_ROOM_MAX_PARTICIPANTS) ||
    !isIntegerInRange(marbles, 0, SHARED_ROOM_MAX_PARTICIPANTS)
  )
    return null;
  return { type: 'edit-broadcast', participantId, expected, marbles };
}

function isSimpleRosterAction(value: unknown): value is Exclude<RoomRosterAction, RoomViewerEdit> {
  return (
    isRoomMode(value) ||
    value === 'open-qr' ||
    value === 'close-qr' ||
    value === 'clear-broadcast' ||
    value === 'clear-all' ||
    value === 'pause' ||
    value === 'next'
  );
}

function decodeHostRoster(value: RecordLike): Extract<HostMessage, { type: 'host.roster' }> | null {
  const { action, expectedRevision } = value;
  // A revision guard is supported only for destructive clear actions.
  if (expectedRevision !== undefined) {
    return (action === 'clear-broadcast' || action === 'clear-all') && isIntegerInRange(expectedRevision, 0)
      ? { type: 'host.roster', action, expectedRevision }
      : null;
  }
  if (isRecord(action)) {
    const edit = parseViewerEdit(action);
    return edit ? { type: 'host.roster', action: edit } : null;
  }
  return isSimpleRosterAction(action) ? { type: 'host.roster', action } : null;
}

function decodeHostBroadcast(value: RecordLike): Extract<HostMessage, { type: 'host.broadcast' }> | null {
  return parseControl(value);
}

function decodeHostSchedule(value: RecordLike): Extract<HostMessage, { type: 'host.schedule' }> | null {
  const preparationId = parseRequestId(value.preparationId);
  const replay = validateRoomReplay(value.replay);
  const playback = validateSharedPlaybackState(value.playback);
  if (preparationId === null || !isValidRequestId(value.requestId) || !replay || !playback) return null;
  return {
    type: 'host.schedule',
    requestId: value.requestId,
    ...(preparationId && { preparationId }),
    replay,
    playback,
  };
}

function decodeHostPlaybackControl(value: RecordLike): Extract<HostMessage, { type: 'host.playback-control' }> | null {
  const playback = validateSharedPlaybackPatch(value.playback);
  if (!isValidRoundId(value.roundId) || !playback) return null;
  return { type: 'host.playback-control', roundId: value.roundId, playback };
}

function decodeHostResult(value: RecordLike): Extract<HostMessage, { type: 'host.result' }> | null {
  const requestId = parseRequestId(value.requestId);
  const winners = parseWinners(value.winners);
  if (requestId === null || !isValidRoundId(value.roundId) || !winners) return null;
  return {
    type: 'host.result',
    roundId: value.roundId,
    winners,
    ...(requestId !== undefined ? { requestId } : {}),
  } satisfies RoomHostResultMessage;
}

function decodeHostCancel(value: RecordLike): Extract<HostMessage, { type: 'host.cancel' }> | null {
  if (!isValidRoundId(value.roundId)) return null;
  return { type: 'host.cancel', roundId: value.roundId };
}

function decodeHostClose(): Extract<HostMessage, { type: 'host.close' }> | null {
  return { type: 'host.close' };
}

function decodeGuestSyncRequest(value: RecordLike): Extract<HostMessage, { type: 'guest.sync-request' }> | null {
  if (!isValidRequestId(value.requestId) || !isValidRoundId(value.roundId)) return null;
  return { type: 'guest.sync-request', requestId: value.requestId, roundId: value.roundId };
}

function decodeHostSyncResponse(value: RecordLike): Extract<HostMessage, { type: 'host.sync-response' }> | null {
  if (!isValidRequestId(value.requestId) || !isValidRoundId(value.roundId)) return null;
  const sample = parsePhysicsSample(value);
  return sample ? { type: 'host.sync-response', requestId: value.requestId, roundId: value.roundId, ...sample } : null;
}

export const hostDecoders: MessageDecoders<HostMessage> = {
  'host.prepare': (value) => decodeHostRequest('host.prepare', value),
  'host.release': (value) => decodeHostRequest('host.release', value),
  'host.roster': decodeHostRoster,
  'host.broadcast': decodeHostBroadcast,
  'host.schedule': decodeHostSchedule,
  'host.playback-control': decodeHostPlaybackControl,
  'host.result': decodeHostResult,
  'host.cancel': decodeHostCancel,
  'host.close': decodeHostClose,
  'guest.sync-request': decodeGuestSyncRequest,
  'host.sync-response': decodeHostSyncResponse,
};
