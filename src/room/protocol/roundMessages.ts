import type { RoomServerMessage, SharedRoomSyncFailureReason } from '../../sharedRoomProtocol';
import { SHARED_ROOM_SYNC_FAILURE_REASONS } from './constants';
import type { MessageDecoders } from './dispatch';
import type { RecordLike } from './guards';
import { isBoundedString, isFiniteNumber, isSafeInteger } from './guards';
import { parsePhysicsSample } from './physicsSample';
import {
  isValidRequestId,
  isValidRoundId,
  isValidToken,
  parseRoomRoundResult,
  parseRoomSnapshot,
  parseScheduledRound,
  validateSharedPlaybackState,
} from './values';

type RoundMessage = Extract<
  RoomServerMessage,
  {
    type:
      | 'round.scheduled'
      | 'round.started'
      | 'round.sync-request'
      | 'round.catchup'
      | 'round.catchup-failed'
      | 'round.playback-control'
      | 'round.result'
      | 'round.cancelled';
  }
>;

function decodeRoundScheduled(value: RecordLike): Extract<RoundMessage, { type: 'round.scheduled' }> | null {
  const round = parseScheduledRound(value.round);
  if (!isValidRequestId(value.requestId) || !round || round.status !== 'scheduled') return null;
  return { type: 'round.scheduled', requestId: value.requestId, round };
}

function decodeRoundStarted(value: RecordLike): Extract<RoundMessage, { type: 'round.started' }> | null {
  const round = parseScheduledRound(value.round);
  return round && round.status === 'running' ? { type: 'round.started', round } : null;
}

function decodeRoundSyncRequest(value: RecordLike): Extract<RoundMessage, { type: 'round.sync-request' }> | null {
  if (!isValidRequestId(value.requestId) || !isValidRoundId(value.roundId) || !isValidToken(value.participantId)) {
    return null;
  }
  return {
    type: 'round.sync-request',
    requestId: value.requestId,
    roundId: value.roundId,
    participantId: value.participantId,
  };
}

function decodeRoundCatchup(value: RecordLike): Extract<RoundMessage, { type: 'round.catchup' }> | null {
  if (!isValidRequestId(value.requestId)) return null;
  const round = parseScheduledRound(value.round);
  if (!round || round.status !== 'running') return null;
  const sample = parsePhysicsSample(value);
  return sample ? { type: 'round.catchup', requestId: value.requestId, round, ...sample } : null;
}

function decodeRoundCatchupFailed(value: RecordLike): Extract<RoundMessage, { type: 'round.catchup-failed' }> | null {
  if (
    !isValidRequestId(value.requestId) ||
    !isValidRoundId(value.roundId) ||
    !(SHARED_ROOM_SYNC_FAILURE_REASONS as readonly unknown[]).includes(value.reason)
  ) {
    return null;
  }
  return {
    type: 'round.catchup-failed',
    requestId: value.requestId,
    roundId: value.roundId,
    reason: value.reason as SharedRoomSyncFailureReason,
  };
}

function decodeRoundPlaybackControl(
  value: RecordLike
): Extract<RoundMessage, { type: 'round.playback-control' }> | null {
  const playback = validateSharedPlaybackState(value.playback);
  if (
    !isValidRoundId(value.roundId) ||
    !isSafeInteger(value.controlSequence) ||
    value.controlSequence <= 0 ||
    !isFiniteNumber(value.effectiveAt) ||
    !playback
  ) {
    return null;
  }
  return {
    type: 'round.playback-control',
    roundId: value.roundId,
    controlSequence: value.controlSequence,
    effectiveAt: value.effectiveAt,
    playback,
  };
}

function decodeRoundResult(value: RecordLike): Extract<RoundMessage, { type: 'round.result' }> | null {
  const result = parseRoomRoundResult(value.result);
  const snapshot = parseRoomSnapshot(value.snapshot);
  return result && snapshot ? { type: 'round.result', result, snapshot } : null;
}

function decodeRoundCancelled(value: RecordLike): Extract<RoundMessage, { type: 'round.cancelled' }> | null {
  const snapshot = parseRoomSnapshot(value.snapshot);
  if (!isValidRoundId(value.roundId) || !isBoundedString(value.reason, 256) || !snapshot) return null;
  return { type: 'round.cancelled', roundId: value.roundId, reason: value.reason, snapshot };
}

export const roundDecoders: MessageDecoders<RoundMessage> = {
  'round.scheduled': decodeRoundScheduled,
  'round.started': decodeRoundStarted,
  'round.sync-request': decodeRoundSyncRequest,
  'round.catchup': decodeRoundCatchup,
  'round.catchup-failed': decodeRoundCatchupFailed,
  'round.playback-control': decodeRoundPlaybackControl,
  'round.result': decodeRoundResult,
  'round.cancelled': decodeRoundCancelled,
};
