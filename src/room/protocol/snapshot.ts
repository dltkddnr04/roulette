import type { RoomParticipant, RoomRoundResult, RoomSnapshot, ScheduledRound } from '../../sharedRoomProtocol';
import {
  SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH,
  SHARED_ROOM_MAX_PARTICIPANTS,
  SHARED_ROOM_PROTOCOL_VERSION,
} from './constants';
import {
  isBoundedString,
  isFiniteNumber,
  isIntegerInRange,
  isRecord,
  isSafeInteger,
  parseOptional,
  type RecordLike,
} from './guards';
import {
  hasRoomSource,
  isRoomMode,
  isRosterSource,
  isValidRequestId,
  isValidRoomCode,
  isValidRoundId,
  isValidToken,
  parseRoomDisplayName,
  roomMarbles,
} from './identity';
import { copyPlayback, DEFAULT_SHARED_PLAYBACK, validateSharedPlaybackState } from './playback';
import { validateRoomReplay } from './replay';

export function parseWinners(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > SHARED_ROOM_MAX_PARTICIPANTS) return null;
  const winners: string[] = [];
  for (const winner of value) {
    if (!isBoundedString(winner, SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH)) return null;
    winners.push(winner);
  }
  return winners;
}

function parsePreparation(value: unknown): { id: string } | null {
  return isRecord(value) && isValidRequestId(value.id) ? { id: value.id } : null;
}

type RoomHeader = Pick<
  RoomSnapshot,
  | 'roomCode'
  | 'revision'
  | 'createdAt'
  | 'updatedAt'
  | 'expiresAt'
  | 'status'
  | 'mode'
  | 'joinsOpen'
  | 'roundEntryPolicy'
> & { participants: unknown[] };

/** Version checks belong to the wire and storage boundaries. Only the
 * persisted form may supply a migrated mode instead of the wire value. */
export function parseRoomHeader(value: RecordLike, mode: unknown = value.mode): RoomHeader | null {
  const { roomCode, revision, createdAt, updatedAt, expiresAt, status, joinsOpen, roundEntryPolicy, participants } =
    value;
  if (
    !isValidRoomCode(roomCode) ||
    !isIntegerInRange(revision, 0) ||
    !isFiniteNumber(createdAt) ||
    !isFiniteNumber(updatedAt) ||
    !isFiniteNumber(expiresAt) ||
    (status !== 'open' && status !== 'closed' && status !== 'expired') ||
    !isRoomMode(mode) ||
    typeof joinsOpen !== 'boolean' ||
    (!hasRoomSource(mode, 'sharing') && joinsOpen) ||
    (roundEntryPolicy !== undefined && roundEntryPolicy !== 'next' && roundEntryPolicy !== 'pause') ||
    !Array.isArray(participants) ||
    participants.length > SHARED_ROOM_MAX_PARTICIPANTS
  )
    return null;
  return {
    roomCode,
    revision,
    createdAt,
    updatedAt,
    expiresAt,
    status,
    mode,
    joinsOpen,
    roundEntryPolicy: roundEntryPolicy ?? 'next',
    participants,
  };
}

export function parseRoomSnapshot(value: unknown): RoomSnapshot | null {
  if (!isRecord(value) || value.protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION) return null;
  const header = parseRoomHeader(value);
  if (!header) return null;
  const preparation = parseOptional(value.preparation, parsePreparation);
  if (preparation === null) return null;
  const participants = parseParticipants(header.participants);
  if (!participants) return null;
  const scheduledRound = parseOptional(value.scheduledRound, parseScheduledRound);
  if (scheduledRound === null) return null;
  const lastResult = parseOptional(value.lastResult, parseRoomRoundResult);
  if (lastResult === null) return null;

  return {
    protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
    ...header,
    ...(preparation && { preparation }),
    participants,
    ...(scheduledRound && { scheduledRound }),
    ...(lastResult && { lastResult }),
  };
}

export function parseParticipantIdentity(value: RecordLike) {
  const { participantId, joinedAt, order } = value;
  const displayName = parseRoomDisplayName(value.displayName);
  if (!isValidToken(participantId) || !displayName || !isFiniteNumber(joinedAt) || !isIntegerInRange(order, 0))
    return null;
  return { participantId, displayName, joinedAt, order };
}

export function parseParticipants(values: readonly unknown[]): RoomParticipant[] | null {
  const participants: RoomParticipant[] = [];
  for (const value of values) {
    if (!isRecord(value)) return null;
    const base = parseParticipantIdentity(value);
    if (!base) return null;
    const { source, marbles } = value;
    if (source === undefined) {
      if (marbles !== undefined) return null;
      participants.push(base);
    } else {
      if (!isRosterSource(source) || !isIntegerInRange(marbles, 1)) return null;
      participants.push({ ...base, source, marbles });
    }
  }
  return roomMarbles(participants) <= SHARED_ROOM_MAX_PARTICIPANTS ? participants : null;
}

export function parseScheduledRound(value: unknown): ScheduledRound | null {
  if (!isRecord(value)) return null;
  const replay = validateRoomReplay(value.replay);
  const playback = value.playback === undefined ? DEFAULT_SHARED_PLAYBACK : validateSharedPlaybackState(value.playback);
  const playbackEffectiveAt = value.playbackEffectiveAt === undefined ? value.startAt : value.playbackEffectiveAt;
  const playbackSequence = value.playbackSequence === undefined ? 0 : value.playbackSequence;
  if (
    !isValidRoundId(value.roundId) ||
    !isSafeInteger(value.sequence) ||
    value.sequence <= 0 ||
    !replay ||
    !isFiniteNumber(value.startAt) ||
    !playback ||
    !isFiniteNumber(playbackEffectiveAt) ||
    !isSafeInteger(playbackSequence) ||
    playbackSequence < 0 ||
    (value.status !== 'scheduled' &&
      value.status !== 'running' &&
      value.status !== 'finished' &&
      value.status !== 'cancelled')
  ) {
    return null;
  }
  return {
    roundId: value.roundId,
    sequence: value.sequence,
    replay,
    startAt: value.startAt,
    status: value.status,
    playback: copyPlayback(playback),
    playbackEffectiveAt,
    playbackSequence,
  };
}

export function parseRoomRoundResult(value: unknown): RoomRoundResult | null {
  if (!isRecord(value)) return null;
  const winners = parseWinners(value.winners);
  if (!isValidRoundId(value.roundId) || !winners || !isFiniteNumber(value.reportedAt)) return null;
  return {
    roundId: value.roundId,
    winners,
    reportedAt: value.reportedAt,
  };
}
