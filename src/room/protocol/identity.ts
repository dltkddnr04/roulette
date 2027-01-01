import { isPlatform, type Platform } from '../../broadcast/platforms';
import type { RoomMode, RoomParticipant, RoomSource } from '../../sharedRoomProtocol';
import {
  ROOM_CODE_PATTERN,
  SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH,
  SHARED_ROOM_MAX_REQUEST_ID_LENGTH,
  SHARED_ROOM_MAX_ROUND_ID_LENGTH,
  SHARED_ROOM_MAX_TOKEN_LENGTH,
} from './constants';
import { isBoundedString } from './guards';

export type RosterSource = Platform | 'legacy';
export function isRosterSource(source: unknown): source is RosterSource {
  return source === 'legacy' || isPlatform(source);
}

export function roomMarbles(participants: readonly Pick<RoomParticipant, 'marbles'>[]): number {
  return participants.reduce((total, member) => total + (member.marbles ?? 1), 0);
}

export function roomRoster(participants: readonly Pick<RoomParticipant, 'displayName' | 'marbles'>[]): string[] {
  return participants.map(({ displayName, marbles }) =>
    marbles && marbles > 1 ? `${displayName}*${marbles}` : displayName
  );
}

export function isRoomMode(value: unknown): value is RoomMode {
  return value === 'sharing' || value === 'broadcast' || value === 'both' || value === 'standby';
}

export function hasRoomSource(mode: RoomMode | undefined, source: RoomSource): boolean {
  return mode === source || mode === 'both';
}

function hasRouletteGrammarCharacter(value: string): boolean {
  // Room participants are plain display names. Do not allow a guest to inject
  // weight, multiplicity, grouping, or input-separator syntax into the host's
  // roulette input.
  return /[,+*/\\]/u.test(value);
}

export function isValidRoomCode(value: unknown): value is string {
  return typeof value === 'string' && ROOM_CODE_PATTERN.test(value);
}

/** Normalize display names for storage and duplicate checks. */
export function normalizeRoomDisplayName(value: string): string {
  const normalized = typeof value.normalize === 'function' ? value.normalize('NFKC') : value;
  return normalized.trim().replace(/\s+/g, ' ');
}

export function parseRoomDisplayName(value: unknown): string | null {
  if (!isBoundedString(value, SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH)) return null;
  const normalized = normalizeRoomDisplayName(value);
  if (!normalized || normalized.length > SHARED_ROOM_MAX_DISPLAY_NAME_LENGTH || hasRouletteGrammarCharacter(normalized))
    return null;
  return normalized;
}

export function isValidRoomDisplayName(value: unknown): value is string {
  return parseRoomDisplayName(value) !== null;
}

export function isValidToken(value: unknown): value is string {
  return isBoundedString(value, SHARED_ROOM_MAX_TOKEN_LENGTH);
}

export function isValidRequestId(value: unknown): value is string {
  return isBoundedString(value, SHARED_ROOM_MAX_REQUEST_ID_LENGTH);
}

export function isValidRoundId(value: unknown): value is string {
  return isBoundedString(value, SHARED_ROOM_MAX_ROUND_ID_LENGTH);
}

export function parseRequestId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return isValidRequestId(value) ? value : null;
}
