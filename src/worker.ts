import type { BroadcastBindings } from './broadcast/server/authorization';
import { broadcastRoute } from './broadcast/server/routes';
import { generateToken, randomBytes } from './server/credentials';
import { jsonError, reply } from './server/http';
import { isRoomMode, isValidRoomCode, SHARED_ROOM_PROTOCOL_VERSION, SHARED_ROOM_TTL_MS } from './sharedRoomProtocol';

export { RoomDurableObject } from './roomDurableObject';

export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  getByName(name: string): DurableObjectStubLike;
}

export interface Env extends BroadcastBindings {
  ASSETS: AssetFetcher;
  ROOMS: DurableObjectNamespaceLike;
}

const ROOM_CREATE_PATH = '/api/rooms';
const MAX_CREATE_ATTEMPTS = 8;
const ROOM_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// QR sockets authenticate with their first protocol message. Neither the
// asset server nor a room socket needs cookies or broadcast request headers.
function withoutCredentials(request: Request): Request {
  if (!request.headers.has('cookie') && !request.headers.has('authorization') && !request.headers.has('x-room-session'))
    return request;
  const anonymous = new Request(request);
  anonymous.headers.delete('cookie');
  anonymous.headers.delete('authorization');
  anonymous.headers.delete('x-room-session');
  return anonymous;
}

function generateRoomCode(): string {
  const bytes = randomBytes(10);
  let roomCode = '';
  for (const byte of bytes) roomCode += ROOM_CODE_ALPHABET[byte & 31];
  return roomCode;
}

async function createRoom(url: URL, env: Env): Promise<Response> {
  const qrPaused = url.searchParams.get('qr') === 'closed';
  const roundEntryPolicy = url.searchParams.get('entries') === 'pause' ? 'pause' : 'next';
  const modes = url.searchParams.getAll('mode');
  const mode = modes[0] ?? 'sharing';
  if (modes.length > 1 || !isRoomMode(mode) || mode === 'standby')
    return jsonError('invalid_mode', 'Invalid room mode', 400);
  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    let roomCode: string;
    let hostToken: string;
    try {
      roomCode = generateRoomCode();
      hostToken = generateToken();
    } catch {
      return jsonError('entropy_unavailable', 'Secure room credentials could not be generated', 503);
    }

    const expiresAt = Date.now() + SHARED_ROOM_TTL_MS;
    let response: Response;
    try {
      const stub = env.ROOMS.getByName(roomCode);
      const internalUrl = new URL('/internal/create', url);
      const internalRequest = new Request(internalUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostToken, roomCode, expiresAt, mode, qrPaused, roundEntryPolicy }),
      });
      response = await stub.fetch(internalRequest);
    } catch {
      return jsonError('room_unavailable', 'The room service is temporarily unavailable', 503);
    }

    if (response.status === 409) continue;
    if (!response.ok) return jsonError('room_unavailable', 'The room could not be created', 503);

    return reply(200, {
      protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
      roomCode,
      hostToken,
      expiresAt,
    });
  }

  return jsonError('room_unavailable', 'A unique room could not be allocated', 503);
}

async function forwardWebSocket(request: Request, env: Env, roomCode: string): Promise<Response> {
  if (!isValidRoomCode(roomCode)) return jsonError('invalid_room_code', 'Room code is invalid', 400);
  if (request.method !== 'GET') return jsonError('method_not_allowed', 'WebSocket rooms require GET', 405);
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return jsonError('upgrade_required', 'A WebSocket upgrade is required', 426);
  }

  try {
    const stub = env.ROOMS.getByName(roomCode);
    const internalUrl = new URL('/ws', request.url);
    return await stub.fetch(new Request(internalUrl, withoutCredentials(request)));
  } catch {
    return jsonError('room_unavailable', 'The room service is temporarily unavailable', 503);
  }
}

export async function fetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  const websocketMatch = /^\/api\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
  if (url.pathname === ROOM_CREATE_PATH || websocketMatch) {
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== url.origin)
      return jsonError('invalid_origin', 'Room access requires the same origin', 403);
  }
  if (url.pathname === ROOM_CREATE_PATH) {
    if (request.method !== 'POST') return jsonError('method_not_allowed', 'Room creation requires POST', 405);
    return await createRoom(url, env);
  }

  if (websocketMatch) return forwardWebSocket(request, env, websocketMatch[1]);

  if (
    url.pathname.startsWith('/api/broadcast/') ||
    (url.pathname.startsWith('/api/rooms/') && url.pathname.includes('/broadcast/'))
  ) {
    return broadcastRoute(request, env, url);
  }

  if (url.pathname.startsWith('/api/')) {
    return jsonError('not_found', 'API route not found', 404);
  }

  return env.ASSETS.fetch(withoutCredentials(request));
}

export default { fetch };
