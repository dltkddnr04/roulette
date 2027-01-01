import { readSessionStorage, writeSessionStorage } from '../../utils/storage';
import { isValidRoomCode, isValidToken } from '../protocol/identity';

const HOST_TOKEN_PREFIX = 'mbr_shared_room_host:';
const HOST_ROOM_CODE_KEY = 'mbr_shared_room_host_code';
const GUEST_SESSION_PREFIX = 'mbr_shared_room_guest:';

export function rememberHost(roomCode: string, token: string): void {
  if (writeSessionStorage(HOST_TOKEN_PREFIX + roomCode, token)) writeSessionStorage(HOST_ROOM_CODE_KEY, roomCode);
}

export function readHost(): { roomCode: string; token: string } | null {
  const roomCode = readSessionStorage(HOST_ROOM_CODE_KEY);
  if (!isValidRoomCode(roomCode)) return null;
  const token = readSessionStorage(HOST_TOKEN_PREFIX + roomCode);
  return isValidToken(token) ? { roomCode, token } : null;
}

export function forgetHost(roomCode: string, token: string | null): void {
  // The closing socket may have been replaced before this callback ran.
  const key = HOST_TOKEN_PREFIX + roomCode;
  if (readSessionStorage(key) !== token) return;
  writeSessionStorage(key, null);
  if (readSessionStorage(HOST_ROOM_CODE_KEY) === roomCode) writeSessionStorage(HOST_ROOM_CODE_KEY, null);
}

export function rememberGuest(roomCode: string, participantId: string, resumeToken: string): void {
  writeSessionStorage(GUEST_SESSION_PREFIX + roomCode, JSON.stringify({ participantId, resumeToken }));
}

export function forgetGuest(roomCode: string): void {
  writeSessionStorage(GUEST_SESSION_PREFIX + roomCode, null);
}

export function getStoredGuestSession(
  roomCode: string
): Readonly<{ participantId: string; resumeToken: string }> | null {
  const raw = readSessionStorage(GUEST_SESSION_PREFIX + roomCode);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { participantId?: unknown; resumeToken?: unknown };
    if (!isValidToken(parsed.participantId) || !isValidToken(parsed.resumeToken)) return null;
    return { participantId: parsed.participantId, resumeToken: parsed.resumeToken };
  } catch {
    return null;
  }
}
