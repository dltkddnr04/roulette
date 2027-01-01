import { isPlatform } from '../../broadcast/platforms';
import type { StoredMember } from '../../broadcast/server/enrollment';
import {
  hasRoomSource,
  type RoomMode,
  type RoomRoundResult,
  type RoundEntryPolicy,
  roomMarbles,
  type ScheduledRound,
  SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH,
  SHARED_ROOM_MAX_PARTICIPANTS,
  SHARED_ROOM_MAX_REQUEST_ID_LENGTH,
  SHARED_ROOM_MAX_ROUND_ID_LENGTH,
  SHARED_ROOM_MAX_TOKEN_LENGTH,
  SHARED_ROOM_PROTOCOL_VERSION,
} from '../../sharedRoomProtocol';
import {
  isBoundedString,
  isFiniteNumber,
  isIntegerInRange,
  isOptional,
  isRecord,
  isSafeInteger,
  parseOptional,
  type RecordLike,
} from '../protocol/guards';
import {
  parseParticipantIdentity,
  parseRoomHeader,
  parseRoomRoundResult,
  parseScheduledRound,
} from '../protocol/snapshot';

export type PersistedScheduledRound = { -readonly [K in keyof ScheduledRound]: ScheduledRound[K] };

export type PersistedSyncRequest = Readonly<{
  requestId: string;
  participantId: string;
  roundId: string;
  createdAt: number;
  expiresAt: number;
}>;

export type PersistedRoomState = {
  protocolVersion: typeof SHARED_ROOM_PROTOCOL_VERSION;
  roomCode: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  status: 'open' | 'closed' | 'expired';
  mode: RoomMode;
  joinsOpen: boolean;
  qrPaused: boolean;
  roundEntryPolicy: RoundEntryPolicy;
  preparation?: Readonly<{ id: string; expiresAt: number; roster: readonly string[] }>;
  participants: StoredMember[];
  donationIds: string[];
  chatIds: string[];
  pendingSyncRequests: PersistedSyncRequest[];
  hostTokenHash: string;
  nextParticipantOrder: number;
  nextSequence: number;
  scheduledRound?: PersistedScheduledRound;
  lastResult?: RoomRoundResult;
  hostDisconnectCheckAt?: number;
};

function isValidHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parseParticipant(participant: unknown): StoredMember | null {
  if (!isRecord(participant)) return null;
  const base = parseParticipantIdentity(participant);
  if (!base) return null;
  if (participant.source === undefined && isValidHash(participant.resumeTokenHash)) {
    return { ...base, resumeTokenHash: participant.resumeTokenHash };
  }
  if (
    (participant.source === 'soop' || isPlatform(participant.source)) &&
    isValidHash(participant.identity) &&
    isSafeInteger(participant.marbles) &&
    participant.marbles > 0 &&
    typeof participant.chatJoined === 'boolean' &&
    (participant.donationCredit === undefined ||
      (isSafeInteger(participant.donationCredit) &&
        participant.donationCredit >= 0 &&
        participant.donationCredit <= SHARED_ROOM_MAX_PARTICIPANTS))
  ) {
    return {
      ...base,
      source: participant.source,
      identity: participant.identity,
      marbles: participant.marbles,
      chatJoined: participant.chatJoined,
      ...(participant.donationCredit !== undefined && { donationCredit: participant.donationCredit }),
    };
  }
  return null;
}

function parseParticipants(values: unknown[]): StoredMember[] | null {
  const participants: StoredMember[] = [];
  for (const value of values) {
    const participant = parseParticipant(value);
    if (!participant) return null;
    participants.push(participant);
  }
  return participants;
}

function parsePendingSyncRequests(value: unknown): PersistedSyncRequest[] | null {
  const values = value === undefined ? [] : value;
  if (!Array.isArray(values) || values.length > SHARED_ROOM_MAX_PARTICIPANTS) return null;
  const requests: PersistedSyncRequest[] = [];
  const ids = new Set<string>();
  for (const pending of values) {
    if (
      !isRecord(pending) ||
      !isBoundedString(pending.requestId, SHARED_ROOM_MAX_REQUEST_ID_LENGTH) ||
      !isBoundedString(pending.participantId, SHARED_ROOM_MAX_TOKEN_LENGTH) ||
      !isBoundedString(pending.roundId, SHARED_ROOM_MAX_ROUND_ID_LENGTH) ||
      !isFiniteNumber(pending.createdAt) ||
      !isFiniteNumber(pending.expiresAt) ||
      pending.expiresAt <= pending.createdAt ||
      ids.has(pending.requestId)
    )
      return null;
    ids.add(pending.requestId);
    requests.push({
      requestId: pending.requestId,
      participantId: pending.participantId,
      roundId: pending.roundId,
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
    });
  }
  return requests;
}

function parsePreparation(value: unknown): NonNullable<PersistedRoomState['preparation']> | null {
  if (
    !isRecord(value) ||
    !isBoundedString(value.id, SHARED_ROOM_MAX_REQUEST_ID_LENGTH) ||
    !isFiniteNumber(value.expiresAt) ||
    !Array.isArray(value.roster) ||
    value.roster.length > SHARED_ROOM_MAX_PARTICIPANTS ||
    !value.roster.every((name) => isBoundedString(name, SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH))
  )
    return null;
  return { id: value.id, expiresAt: value.expiresAt, roster: value.roster.slice() };
}

function parseReceipts(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SHARED_ROOM_MAX_PARTICIPANTS * 2 || !value.every(isValidHash))
    return null;
  return value.slice();
}

function parseRoomMetadata(value: RecordLike) {
  const { hostTokenHash, nextParticipantOrder, nextSequence, qrPaused, hostDisconnectCheckAt } = value;
  if (
    !isValidHash(hostTokenHash) ||
    !isIntegerInRange(nextParticipantOrder, 0) ||
    !isIntegerInRange(nextSequence, 0) ||
    (qrPaused !== undefined && typeof qrPaused !== 'boolean') ||
    !isOptional(hostDisconnectCheckAt, isFiniteNumber)
  )
    return null;
  const donationIds = parseReceipts(value.donationIds);
  const chatIds = parseReceipts(value.chatIds);
  const pendingSyncRequests = parsePendingSyncRequests(value.pendingSyncRequests);
  if (!donationIds || !chatIds || !pendingSyncRequests) return null;
  return {
    hostTokenHash,
    nextParticipantOrder,
    nextSequence,
    qrPaused: qrPaused === true,
    donationIds,
    chatIds,
    pendingSyncRequests,
    ...(hostDisconnectCheckAt !== undefined && { hostDisconnectCheckAt }),
  };
}

export function parsePersistedState(value: unknown): PersistedRoomState | null {
  if (!isRecord(value) || !isIntegerInRange(value.protocolVersion, 1, SHARED_ROOM_PROTOCOL_VERSION)) return null;
  // Pre-v6 rooms offered both sources with a separate QR admission switch.
  const mode = value.protocolVersion < 6 && value.mode === undefined ? 'both' : value.mode;
  const header = parseRoomHeader(value, mode);
  if (!header) return null;
  const metadata = parseRoomMetadata(value);
  if (!metadata) return null;
  const participants = parseParticipants(header.participants);
  if (!participants || roomMarbles(participants) > SHARED_ROOM_MAX_PARTICIPANTS) return null;
  const preparation = parseOptional(value.preparation, parsePreparation);
  const scheduledRound = parseOptional(value.scheduledRound, parseScheduledRound);
  const lastResult = parseOptional(value.lastResult, parseRoomRoundResult);
  if (preparation === null || scheduledRound === null || lastResult === null) return null;
  return {
    protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
    ...header,
    ...metadata,
    qrPaused: hasRoomSource(header.mode, 'sharing') ? !header.joinsOpen : metadata.qrPaused,
    participants,
    ...(preparation && { preparation }),
    ...(scheduledRound && { scheduledRound }),
    ...(lastResult && { lastResult }),
  };
}
