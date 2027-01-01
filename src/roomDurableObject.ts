import { validLinkId } from './broadcast/control';
import { isPlatform } from './broadcast/platforms';
import type { BroadcastBindings } from './broadcast/server/authorization';
import { admitEntries, type StoredMember } from './broadcast/server/enrollment';
import type { BroadcastEntry, EntryAward, EntryTarget } from './broadcast/server/entries';
import { reply } from './broadcast/server/http';
import { RoomStreams } from './broadcast/server/room';
import { allowedOrigin } from './broadcast/server/routes';
import { AVATAR_PAGE_SIZE, type RoomAvatar } from './roomAvatar';
import {
  entriesPaused,
  hasRoomSource,
  isRoomMode,
  isValidRoomCode,
  isValidRoomDisplayName,
  normalizeRoomDisplayName,
  parseRoomClientMessage,
  type ReplayDescriptor,
  ROOM_VERSION_ERROR,
  type RoomClientMessage,
  type RoomMode,
  type RoomParticipant,
  type RoomRoundResult,
  type RoomServerMessage,
  type RoomSnapshot,
  type RoundEntryPolicy,
  roomMarbles,
  roomRoster,
  type ScheduledRound,
  SHARED_ROOM_CONTROL_LEAD_MS,
  SHARED_ROOM_MAX_MESSAGE_BYTES,
  SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH,
  SHARED_ROOM_MAX_PARTICIPANTS,
  SHARED_ROOM_MAX_REQUEST_ID_LENGTH,
  SHARED_ROOM_MAX_ROUND_ID_LENGTH,
  SHARED_ROOM_MAX_TOKEN_LENGTH,
  SHARED_ROOM_PROTOCOL_VERSION,
  SHARED_ROOM_START_LEAD_MS,
  SHARED_ROOM_SYNC_FAILURE_REASONS,
  SHARED_ROOM_TTL_MS,
  type SharedPlaybackState,
  type SharedRoomSyncFailureReason,
  validateRoomReplay,
  validateSharedPlaybackState,
} from './sharedRoomProtocol';

const ROOM_STATE_TABLE = 'room_state';
const ROOM_STATE_ID = 1;
const ROOM_TAG = 'room';
const HOST_DISCONNECT_GRACE_MS = 2500;
const PREPARATION_TIMEOUT_MS = 120_000;
const SYNC_REQUEST_TIMEOUT_MS = 10_000;
const SYNC_SAMPLE_MAX_AGE_MS = 5_000;
const SYNC_SAMPLE_MAX_FUTURE_MS = 2_000;
const MAX_INTERNAL_CREATE_BODY_BYTES = 16 * 1024;
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

type RoomRole = 'unknown' | 'host' | 'guest';

type SocketAttachment = Readonly<{
  role: RoomRole;
  broadcastSession?: string;
  authenticated: boolean;
  // Undefined until this socket subscribes. -1 marks a completed initial sync.
  avatarCursor?: number;
  participantId?: string;
  supportsPhysicsTickCatchUp?: true;
}>;

type PersistedScheduledRound = {
  roundId: string;
  sequence: number;
  replay: ReplayDescriptor;
  startAt: number;
  status: ScheduledRound['status'];
  playback: SharedPlaybackState;
  playbackEffectiveAt: number;
  playbackSequence: number;
};

type PersistedSyncRequest = {
  requestId: string;
  participantId: string;
  roundId: string;
  createdAt: number;
  expiresAt: number;
};

type PersistedRoomState = {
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
  preparation?: { id: string; expiresAt: number; roster: string[] };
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

interface SqlCursorLike {
  toArray?: () => unknown[];
  [Symbol.iterator]?: () => Iterator<unknown>;
}

interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): unknown;
}

interface DurableObjectStorageLike {
  sql: SqlStorageLike;
  setAlarm(timestamp: number): Promise<void> | void;
  deleteAlarm?: () => Promise<void> | void;
}

interface RoomWebSocket extends WebSocket {
  serializeAttachment?: (attachment: SocketAttachment & { protocolVersion: number }) => void;
  deserializeAttachment?: () => unknown;
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  acceptWebSocket(socket: RoomWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): RoomWebSocket[];
}

type JsonRecord = Record<string, unknown>;

function publicMember({ participantId, displayName, joinedAt, order, source, marbles }: StoredMember): RoomParticipant {
  const member = { participantId, displayName, joinedAt, order };
  if (!source) return member;
  return { ...member, source: isPlatform(source) ? source : 'legacy', marbles };
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if ((codePoint >= 0 && codePoint <= 0x1f) || (codePoint >= 0x7f && codePoint <= 0x9f)) return true;
  }
  return false;
}

function isBoundedString(value: unknown, maximum: number, allowEmpty = false): value is string {
  return (
    typeof value === 'string' &&
    (allowEmpty || value.length > 0) &&
    value.length <= maximum &&
    !hasControlCharacter(value)
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function jsonError(code: string, message: string, status: number): Response {
  return jsonResponse({ error: code, code, message }, status);
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let result = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const value = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);

    result += BASE64URL_ALPHABET[(value >>> 18) & 63];
    result += BASE64URL_ALPHABET[(value >>> 12) & 63];
    if (second !== undefined) result += BASE64URL_ALPHABET[(value >>> 6) & 63];
    if (third !== undefined) result += BASE64URL_ALPHABET[value & 63];
  }
  return result;
}

function generateToken(byteLength = 32): string {
  return encodeBase64Url(randomBytes(byteLength));
}

function bytesToHex(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

async function hashSecret(secret: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return bytesToHex(new Uint8Array(digest));
}

function equalSecrets(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function rowsFromSqlResult(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== 'object') return [];

  const cursor = result as SqlCursorLike;
  if (typeof cursor.toArray === 'function') return cursor.toArray();
  if (typeof cursor[Symbol.iterator] === 'function') return Array.from(cursor as Iterable<unknown>);
  return [];
}

function isValidHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function refreshRoomExpiry(state: PersistedRoomState, now: number): boolean {
  const nextExpiry = Math.max(state.expiresAt, now + SHARED_ROOM_TTL_MS);
  if (nextExpiry === state.expiresAt) return false;
  state.expiresAt = nextExpiry;
  return true;
}

function cloneReplay(replay: ReplayDescriptor): ReplayDescriptor {
  return {
    ...replay,
    participants: replay.participants.slice(),
    winnerRange: { ...replay.winnerRange },
  };
}

function cloneRound(round: PersistedScheduledRound): ScheduledRound {
  return {
    roundId: round.roundId,
    sequence: round.sequence,
    replay: cloneReplay(round.replay),
    startAt: round.startAt,
    status: round.status,
    playback: { ...round.playback },
    playbackEffectiveAt: round.playbackEffectiveAt,
    playbackSequence: round.playbackSequence,
  };
}

function cloneResult(result: RoomRoundResult): RoomRoundResult {
  return {
    roundId: result.roundId,
    winners: result.winners.slice(),
    reportedAt: result.reportedAt,
  };
}

function parsePersistedRound(value: unknown): PersistedScheduledRound | undefined {
  if (!isRecord(value)) return undefined;
  const replay = validateRoomReplay(value.replay);
  const playback =
    value.playback === undefined ? { speed: 1, fastForward: false } : validateSharedPlaybackState(value.playback);
  const playbackEffectiveAt = value.playbackEffectiveAt === undefined ? value.startAt : value.playbackEffectiveAt;
  const playbackSequence = value.playbackSequence === undefined ? 0 : value.playbackSequence;
  if (
    !isBoundedString(value.roundId, SHARED_ROOM_MAX_ROUND_ID_LENGTH) ||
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
    return undefined;
  }
  return {
    roundId: value.roundId,
    sequence: value.sequence,
    replay,
    startAt: value.startAt,
    status: value.status,
    playback,
    playbackEffectiveAt,
    playbackSequence,
  };
}

function parsePersistedResult(value: unknown): RoomRoundResult | undefined {
  if (!isRecord(value) || !isBoundedString(value.roundId, SHARED_ROOM_MAX_ROUND_ID_LENGTH)) return undefined;
  if (!Array.isArray(value.winners) || value.winners.length > SHARED_ROOM_MAX_PARTICIPANTS) return undefined;
  if (!isFiniteNumber(value.reportedAt)) return undefined;
  const winners: string[] = [];
  for (const winner of value.winners) {
    if (!isBoundedString(winner, SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH)) return undefined;
    winners.push(winner);
  }
  return { roundId: value.roundId, winners, reportedAt: value.reportedAt };
}

function parsePersistedState(value: unknown): PersistedRoomState | null {
  if (!isRecord(value)) return null;
  // Pre-v6 rooms offered both sources with a separate QR admission switch.
  const mode = value.protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION && value.mode === undefined ? 'both' : value.mode;
  if (
    // Old room records and unversioned replays remain readable after an upgrade.
    (value.protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION &&
      value.protocolVersion !== 5 &&
      value.protocolVersion !== 4 &&
      value.protocolVersion !== 3 &&
      value.protocolVersion !== 2 &&
      value.protocolVersion !== 1) ||
    !isValidRoomCode(value.roomCode) ||
    !isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !isFiniteNumber(value.createdAt) ||
    !isFiniteNumber(value.updatedAt) ||
    !isFiniteNumber(value.expiresAt) ||
    (value.status !== 'open' && value.status !== 'closed' && value.status !== 'expired') ||
    typeof value.joinsOpen !== 'boolean' ||
    (value.qrPaused !== undefined && typeof value.qrPaused !== 'boolean') ||
    !isRoomMode(mode) ||
    (!hasRoomSource(mode, 'sharing') && value.joinsOpen) ||
    (value.roundEntryPolicy !== undefined && value.roundEntryPolicy !== 'next' && value.roundEntryPolicy !== 'pause') ||
    !Array.isArray(value.participants) ||
    value.participants.length > SHARED_ROOM_MAX_PARTICIPANTS ||
    !isValidHash(value.hostTokenHash) ||
    !isSafeInteger(value.nextParticipantOrder) ||
    value.nextParticipantOrder < 0 ||
    !isSafeInteger(value.nextSequence) ||
    value.nextSequence < 0
  ) {
    return null;
  }

  const donationIds = value.donationIds === undefined ? [] : value.donationIds;
  const chatIds = value.chatIds === undefined ? [] : value.chatIds;
  const validReceipts = (ids: unknown): ids is string[] =>
    Array.isArray(ids) && ids.length <= SHARED_ROOM_MAX_PARTICIPANTS * 2 && ids.every(isValidHash);
  if (!validReceipts(donationIds) || !validReceipts(chatIds)) return null;
  const participants: StoredMember[] = [];
  for (const participant of value.participants) {
    if (!isRecord(participant)) return null;
    if (
      !isBoundedString(participant.participantId, SHARED_ROOM_MAX_TOKEN_LENGTH) ||
      !isValidRoomDisplayName(participant.displayName) ||
      !isFiniteNumber(participant.joinedAt) ||
      !isSafeInteger(participant.order) ||
      participant.order < 0
    ) {
      return null;
    }
    const base = {
      participantId: participant.participantId,
      displayName: normalizeRoomDisplayName(participant.displayName),
      joinedAt: participant.joinedAt,
      order: participant.order,
    };
    if (participant.source === undefined && isValidHash(participant.resumeTokenHash)) {
      participants.push({ ...base, resumeTokenHash: participant.resumeTokenHash });
    } else if (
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
      participants.push({
        ...base,
        source: participant.source,
        identity: participant.identity,
        marbles: participant.marbles,
        chatJoined: participant.chatJoined,
        ...(participant.donationCredit !== undefined && { donationCredit: participant.donationCredit }),
      });
    } else return null;
  }
  if (roomMarbles(participants) > SHARED_ROOM_MAX_PARTICIPANTS) return null;

  const scheduledRound = value.scheduledRound === undefined ? undefined : parsePersistedRound(value.scheduledRound);
  if (value.scheduledRound !== undefined && !scheduledRound) return null;
  const lastResult = value.lastResult === undefined ? undefined : parsePersistedResult(value.lastResult);
  if (value.lastResult !== undefined && !lastResult) return null;
  const rawPendingSyncRequests = value.pendingSyncRequests === undefined ? [] : value.pendingSyncRequests;
  if (!Array.isArray(rawPendingSyncRequests) || rawPendingSyncRequests.length > SHARED_ROOM_MAX_PARTICIPANTS)
    return null;
  const pendingSyncRequests: PersistedSyncRequest[] = [];
  const pendingRequestIds = new Set<string>();
  for (const pending of rawPendingSyncRequests) {
    if (
      !isRecord(pending) ||
      !isBoundedString(pending.requestId, SHARED_ROOM_MAX_REQUEST_ID_LENGTH) ||
      !isBoundedString(pending.participantId, SHARED_ROOM_MAX_TOKEN_LENGTH) ||
      !isBoundedString(pending.roundId, SHARED_ROOM_MAX_ROUND_ID_LENGTH) ||
      !isFiniteNumber(pending.createdAt) ||
      !isFiniteNumber(pending.expiresAt) ||
      pending.expiresAt <= pending.createdAt ||
      pendingRequestIds.has(pending.requestId)
    ) {
      return null;
    }
    pendingRequestIds.add(pending.requestId);
    pendingSyncRequests.push({
      requestId: pending.requestId,
      participantId: pending.participantId,
      roundId: pending.roundId,
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
    });
  }

  if (value.hostDisconnectCheckAt !== undefined && !isFiniteNumber(value.hostDisconnectCheckAt)) return null;

  const state: PersistedRoomState = {
    protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
    roomCode: value.roomCode,
    revision: value.revision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    expiresAt: value.expiresAt,
    status: value.status,
    mode,
    joinsOpen: value.joinsOpen,
    qrPaused: hasRoomSource(mode, 'sharing') ? !value.joinsOpen : value.qrPaused === true,
    roundEntryPolicy: value.roundEntryPolicy ?? 'next',
    donationIds,
    chatIds,
    participants,
    pendingSyncRequests,
    hostTokenHash: value.hostTokenHash,
    nextParticipantOrder: value.nextParticipantOrder,
    nextSequence: value.nextSequence,
  };
  if (scheduledRound) state.scheduledRound = scheduledRound;
  if (value.preparation !== undefined) {
    const item = value.preparation;
    if (
      !isRecord(item) ||
      !isBoundedString(item.id, SHARED_ROOM_MAX_REQUEST_ID_LENGTH) ||
      !isFiniteNumber(item.expiresAt) ||
      !Array.isArray(item.roster) ||
      item.roster.length > SHARED_ROOM_MAX_PARTICIPANTS ||
      !item.roster.every((name) => isBoundedString(name, SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH))
    )
      return null;
    state.preparation = { id: item.id, expiresAt: item.expiresAt, roster: item.roster };
  }
  if (lastResult) state.lastResult = lastResult;
  if (value.hostDisconnectCheckAt !== undefined) state.hostDisconnectCheckAt = value.hostDisconnectCheckAt;
  return state;
}

function attachmentRole(value: unknown): SocketAttachment {
  if (!isRecord(value)) return { role: 'unknown', authenticated: false };
  const role = value.role;
  const participantId = value.participantId;
  const supportsPhysicsTickCatchUp = value.supportsPhysicsTickCatchUp;
  if (
    (role !== 'unknown' && role !== 'host' && role !== 'guest') ||
    typeof value.authenticated !== 'boolean' ||
    (participantId !== undefined && !isBoundedString(participantId, SHARED_ROOM_MAX_TOKEN_LENGTH)) ||
    (supportsPhysicsTickCatchUp !== undefined && supportsPhysicsTickCatchUp !== true)
  ) {
    return { role: 'unknown', authenticated: false };
  }
  return {
    role,
    authenticated: value.authenticated,
    ...(isSafeInteger(value.avatarCursor) && value.avatarCursor >= -1 && { avatarCursor: value.avatarCursor }),
    ...(role === 'host' && validLinkId(value.broadcastSession) && { broadcastSession: value.broadcastSession }),
    ...(typeof participantId === 'string' ? { participantId } : {}),
    ...(supportsPhysicsTickCatchUp === true ? { supportsPhysicsTickCatchUp: true as const } : {}),
  };
}

function requestIdFromUnknown(value: unknown): string | undefined {
  if (!isRecord(value) || !isBoundedString(value.requestId, SHARED_ROOM_MAX_REQUEST_ID_LENGTH)) return undefined;
  return value.requestId;
}

function protocolMismatch(value: unknown): boolean {
  return isRecord(value) && value.type === 'hello' && value.protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION;
}

function messageByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export class RoomDurableObject {
  private readonly attachments = new WeakMap<object, SocketAttachment>();

  private streams?: RoomStreams;
  private admission: EntryTarget['currentSnapshot'] = null;
  private profileTargets?: { expiresAt: number; viewers: Map<string, StoredMember> };

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: BroadcastBindings = {}
  ) {
    this.ensureTable();
    // Keeping photos outside room_state makes all non-photo snapshots, hot
    // roster updates, replay descriptors and alarm writes independent of size.
    this.state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS room_avatars (
      seq INTEGER PRIMARY KEY, participantId TEXT NOT NULL, image TEXT NOT NULL, broadcast INTEGER NOT NULL
    )`);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/internal/create') return await this.handleCreate(request);
      const streamPath = /^\/internal\/broadcast\/([a-z]+)\/(authorize|callback|remember|restore)$/.exec(url.pathname);
      if (streamPath && request.method === 'POST') {
        if (!allowedOrigin(url, this.env)) return reply(403);
        const [, source, action] = streamPath;
        const data = await this.readJsonBody(request, MAX_INTERNAL_CREATE_BODY_BYTES);
        if (!data) return reply(400);
        const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{1,256})$/)?.[1];
        const digest = action !== 'callback' && token ? await hashSecret(token) : null;
        const state = this.readState();
        const tab = this.hostTab();
        if (
          !state ||
          state.status !== 'open' ||
          state.expiresAt <= Date.now() ||
          !tab ||
          !hasRoomSource(state.mode, 'broadcast')
        )
          return reply(403);
        if (action !== 'callback') {
          if (!digest || !equalSecrets(digest, state.hostTokenHash) || tab !== request.headers.get('x-room-session'))
            return reply(403);
        } else if (!this.streams || this.streams.tab !== tab) return reply(403);
        return await this.streamsFor(tab, state).request(source, action, url.origin, data);
      }
      if (url.pathname !== '/ws') return jsonError('not_found', 'Room route not found', 404);
      return await this.handleWebSocket(request);
    } catch {
      return jsonError('room_unavailable', 'The room service is temporarily unavailable', 503);
    }
  }

  async alarm(): Promise<void> {
    const state = this.readState();
    if (!state) return;

    const now = Date.now();
    if (now >= state.expiresAt) {
      await this.expireRoom(state);
      return;
    }

    if (state.preparation && now >= state.preparation.expiresAt) this.releasePreparation(state);
    const overdueSyncRequests = state.pendingSyncRequests.filter((pending) => now >= pending.expiresAt);
    if (overdueSyncRequests.length > 0) {
      state.pendingSyncRequests = state.pendingSyncRequests.filter((pending) => now < pending.expiresAt);
      this.writeState(state);
      for (const pending of overdueSyncRequests) this.failSyncRequest(pending, 'timeout');
    }

    if (state.hostDisconnectCheckAt !== undefined && now >= state.hostDisconnectCheckAt) {
      state.hostDisconnectCheckAt = undefined;
      if (state.scheduledRound?.status === 'scheduled' && !this.isHostConnected()) {
        await this.cancelRound(state, state.scheduledRound.roundId, 'host_unavailable');
        return;
      }
      this.writeState(state);
    }

    const scheduledRound = state.scheduledRound;
    if (scheduledRound?.status === 'scheduled') {
      if (now < scheduledRound.startAt) {
        await this.scheduleAlarm(state);
        return;
      }
      await this.startScheduledRoundIfDue(state, now);
      return;
    }

    await this.scheduleAlarm(state);
  }

  async webSocketMessage(webSocket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const socket = webSocket as RoomWebSocket;
    if (typeof message !== 'string') {
      this.sendError(socket, 'invalid_message', 'Only JSON text messages are supported');
      return;
    }
    if (messageByteLength(message) > SHARED_ROOM_MAX_MESSAGE_BYTES) {
      this.sendError(socket, 'message_too_large', 'Message exceeds the room message limit');
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(message) as unknown;
    } catch {
      this.sendError(socket, 'invalid_message', 'Message must be valid JSON');
      return;
    }

    if (protocolMismatch(raw)) {
      this.sendError(socket, 'protocol_mismatch', ROOM_VERSION_ERROR);
      return;
    }

    const parsed = parseRoomClientMessage(raw);
    if (!parsed) {
      if (isRecord(raw) && raw.type === 'host.schedule' && !validateRoomReplay(raw.replay)) {
        this.sendError(socket, 'invalid_replay', 'Replay descriptor is invalid', requestIdFromUnknown(raw));
      } else if (isRecord(raw) && raw.type === 'host.result') {
        this.sendError(socket, 'invalid_winners', 'Winner list is invalid', requestIdFromUnknown(raw));
      } else {
        this.sendError(socket, 'invalid_message', 'Message does not match the room protocol');
      }
      return;
    }

    try {
      await this.handleMessage(socket, parsed);
    } catch {
      this.sendError(socket, 'room_unavailable', 'The room service could not process the message');
    }
  }

  async webSocketClose(webSocket: WebSocket, code = 1000): Promise<void> {
    const socket = webSocket as RoomWebSocket;
    const attachment = this.getAttachment(socket);
    // Complete the close handshake even when the peer initiated it. The
    // disconnect of a replaced host must not invalidate its successor's work.
    this.setAttachment(socket, { role: 'unknown', authenticated: false });
    this.safeClose(socket, code >= 3000 && code <= 4999 ? code : 1000, '');
    if (!attachment.authenticated || attachment.role !== 'host' || this.isHostConnected()) return;
    this.streams?.disconnected(() => this.disposeStreams());

    const state = this.readState();
    if (!state) return;
    if (state.preparation) this.releasePreparation(state);
    if (state.pendingSyncRequests.length > 0) {
      const pending = state.pendingSyncRequests.slice();
      state.pendingSyncRequests = [];
      this.writeState(state);
      for (const request of pending) this.failSyncRequest(request, 'host_unavailable');
    }
    if (state.status !== 'open' || state.scheduledRound?.status !== 'scheduled') return;
    state.hostDisconnectCheckAt = Date.now() + HOST_DISCONNECT_GRACE_MS;
    this.writeState(state);
    await this.scheduleAlarm(state);
  }

  async webSocketError(webSocket: WebSocket): Promise<void> {
    await this.webSocketClose(webSocket);
  }

  private ensureTable(): void {
    this.state.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${ROOM_STATE_TABLE} (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        value TEXT NOT NULL
      )`
    );
  }

  private readState(): PersistedRoomState | null {
    this.ensureTable();
    const result = this.state.storage.sql.exec(`SELECT value FROM ${ROOM_STATE_TABLE} WHERE id = ?`, ROOM_STATE_ID);
    const rows = rowsFromSqlResult(result);
    if (rows.length === 0) return null;

    const row = rows[0];
    const serialized = typeof row === 'string' ? row : isRecord(row) ? row.value : undefined;
    if (typeof serialized !== 'string') return null;
    try {
      return parsePersistedState(JSON.parse(serialized) as unknown);
    } catch {
      return null;
    }
  }

  private updateAdmission(state: PersistedRoomState) {
    // A burst can finish hundreds of downloads between roster writes. Index
    // the committed viewers once instead of reparsing the room for every photo.
    this.profileTargets = undefined;
    if (state.status === 'open' && hasRoomSource(state.mode, 'broadcast')) {
      const viewers = new Map<string, StoredMember>();
      for (const member of state.participants) if (member.source) viewers.set(member.participantId, member);
      this.profileTargets = { expiresAt: state.expiresAt, viewers };
    }
    this.admission = {
      status: state.status,
      roundEntryPolicy: state.roundEntryPolicy,
      ...(state.preparation && { preparation: { id: state.preparation.id } }),
      ...(state.scheduledRound && { scheduledRound: { status: state.scheduledRound.status } }),
    };
  }

  private writeState(state: PersistedRoomState): void {
    this.ensureTable();
    this.state.storage.sql.exec(
      `INSERT INTO ${ROOM_STATE_TABLE} (id, value) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
      ROOM_STATE_ID,
      JSON.stringify(state)
    );
    if (this.streams) this.updateAdmission(state);
  }

  private deleteState(): void {
    this.ensureTable();
    this.state.storage.sql.exec('DELETE FROM room_avatars');
    this.state.storage.sql.exec(`DELETE FROM ${ROOM_STATE_TABLE} WHERE id = ?`, ROOM_STATE_ID);
  }

  private async handleCreate(request: Request): Promise<Response> {
    if (request.method !== 'POST') return jsonError('method_not_allowed', 'Room creation requires POST', 405);
    const body = await this.readJsonBody(request, MAX_INTERNAL_CREATE_BODY_BYTES);
    if (!body || !isBoundedString(body.hostToken, SHARED_ROOM_MAX_TOKEN_LENGTH)) {
      return jsonError('invalid_request', 'Room creation payload is invalid', 400);
    }
    const mode = body.mode === undefined ? 'sharing' : body.mode;
    if (!isValidRoomCode(body.roomCode) || !isFiniteNumber(body.expiresAt) || !isRoomMode(mode) || mode === 'standby') {
      return jsonError('invalid_request', 'Room creation payload is invalid', 400);
    }

    const hostTokenHash = await hashSecret(body.hostToken);
    const existing = this.readState();
    if (existing) return jsonError('room_exists', 'Room already exists', 409);

    const now = Date.now();
    if (body.expiresAt <= now || body.expiresAt > now + SHARED_ROOM_TTL_MS + 60_000) {
      return jsonError('invalid_request', 'Room expiration is invalid', 400);
    }

    const state: PersistedRoomState = {
      protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
      roomCode: body.roomCode,
      revision: 0,
      createdAt: now,
      updatedAt: now,
      expiresAt: body.expiresAt,
      status: 'open',
      mode,
      joinsOpen: hasRoomSource(mode, 'sharing') && body.qrPaused !== true,
      qrPaused: body.qrPaused === true,
      roundEntryPolicy: body.roundEntryPolicy === 'pause' ? 'pause' : 'next',
      donationIds: [],
      chatIds: [],
      participants: [],
      pendingSyncRequests: [],
      hostTokenHash,
      nextParticipantOrder: 0,
      nextSequence: 0,
    };
    this.state.storage.sql.exec('DELETE FROM room_avatars');
    this.writeState(state);
    await this.scheduleAlarm(state);
    return jsonResponse({
      protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
      roomCode: state.roomCode,
      expiresAt: state.expiresAt,
    });
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    if (request.method !== 'GET') return jsonError('method_not_allowed', 'WebSocket rooms require GET', 405);
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return jsonError('upgrade_required', 'A WebSocket upgrade is required', 426);
    }

    const state = this.readState();
    if (!state) return jsonError('room_not_found', 'Room was not found', 404);
    if (Date.now() >= state.expiresAt) {
      await this.expireRoom(state);
      return jsonError('room_expired', 'Room has expired', 410);
    }

    const pairConstructor = (
      globalThis as unknown as {
        WebSocketPair?: new () => { 0: RoomWebSocket; 1: RoomWebSocket };
      }
    ).WebSocketPair;
    if (!pairConstructor) return jsonError('websocket_unavailable', 'WebSockets are unavailable', 503);

    const pair = new pairConstructor();
    const clientSocket = pair[0];
    const serverSocket = pair[1];
    this.state.acceptWebSocket(serverSocket, [ROOM_TAG]);
    this.setAttachment(serverSocket, { role: 'unknown', authenticated: false });
    return new Response(null, {
      status: 101,
      webSocket: clientSocket,
    } as ResponseInit & { webSocket: RoomWebSocket });
  }

  private async readJsonBody(request: Request, maximumBytes: number): Promise<JsonRecord | null> {
    const contentLength = request.headers.get('content-length');
    if (contentLength !== null && Number(contentLength) > maximumBytes) return null;
    const text = await request.text();
    if (messageByteLength(text) > maximumBytes) return null;
    try {
      const parsed = JSON.parse(text) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async handleMessage(socket: RoomWebSocket, message: RoomClientMessage): Promise<void> {
    if (message.type === 'ping') {
      // A hibernating room socket can outlive in-memory OAuth sessions.
      // Reconcile only the owner's link handles on the existing clock ping.
      const owner = this.getAttachment(socket);
      const includeLinks = owner.authenticated && owner.role === 'host' && owner.broadcastSession;
      if (includeLinks && this.streams?.tab === owner.broadcastSession) this.streams?.heartbeat();
      this.send(socket, {
        type: 'pong',
        id: message.id,
        clientSentAt: message.clientSentAt,
        serverTime: Date.now(),
        ...(includeLinks && { streamIds: this.streams?.activeIds() ?? [] }),
      });
      return;
    }
    if (message.type === 'hello') {
      await this.handleHello(socket, message);
      return;
    }

    const attachment = this.getAttachment(socket);
    if (message.type === 'avatar.sync') {
      this.syncAvatars(socket, attachment);
    } else if (message.type === 'host.broadcast') {
      if (!this.requireHost(socket, attachment) || !attachment.broadcastSession) return;
      const state = this.readState();
      if (!state || state.status !== 'open' || state.expiresAt <= Date.now()) {
        this.sendError(socket, 'room_closed', 'Room is closed');
        return;
      }
      if (!hasRoomSource(state.mode, 'broadcast')) {
        if (message.action === 'stop' && this.streams?.tab === attachment.broadcastSession) {
          this.streams.control(message);
          return;
        }
        this.sendError(socket, 'broadcast_disabled', 'Broadcast mode is off.');
        return;
      }
      this.streamsFor(attachment.broadcastSession, state).control(message);
    } else if (message.type === 'host.roster' || message.type === 'host.prepare' || message.type === 'host.release') {
      await this.handleRoster(socket, attachment, message);
    } else if (message.type === 'host.schedule') {
      await this.handleSchedule(socket, attachment, message);
    } else if (message.type === 'guest.sync-request') {
      await this.handleGuestSyncRequest(socket, attachment, message);
    } else if (message.type === 'host.sync-response') {
      await this.handleHostSyncResponse(socket, attachment, message);
    } else if (message.type === 'host.playback-control') {
      await this.handlePlaybackControl(socket, attachment, message);
    } else if (message.type === 'host.result') {
      await this.handleResult(socket, attachment, message);
    } else if (message.type === 'host.cancel') {
      await this.handleCancel(socket, attachment, message);
    } else if (message.type === 'host.close') {
      await this.handleClose(socket, attachment);
    } else if (message.type === 'leave') {
      await this.handleLeave(socket, attachment);
    }
  }

  private async handleGuestSyncRequest(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'guest.sync-request' }>
  ): Promise<void> {
    if (!attachment.authenticated || attachment.role !== 'guest' || !attachment.participantId) {
      this.sendError(socket, 'not_authenticated', 'Guest authentication is required', message.requestId);
      return;
    }
    if (!attachment.supportsPhysicsTickCatchUp) {
      this.sendError(socket, 'unsupported_capability', 'Physics tick catch-up is not enabled', message.requestId);
      return;
    }

    const state = this.readState();
    if (!state) {
      this.sendCatchupFailed(socket, message.requestId, message.roundId, 'room_closed');
      return;
    }
    const now = Date.now();
    if (now >= state.expiresAt) {
      await this.expireRoom(state);
      this.sendCatchupFailed(socket, message.requestId, message.roundId, 'room_closed');
      return;
    }
    if (state.status !== 'open') {
      this.sendCatchupFailed(socket, message.requestId, message.roundId, 'room_closed');
      return;
    }

    const round = state.scheduledRound;
    if (!round || round.roundId !== message.roundId || round.status !== 'running') {
      this.sendCatchupFailed(socket, message.requestId, message.roundId, 'round_not_running');
      return;
    }

    const hostSocket = this.findCatchUpCapableHost();
    if (!hostSocket) {
      this.sendCatchupFailed(socket, message.requestId, message.roundId, 'host_unavailable');
      return;
    }

    const existing = state.pendingSyncRequests.find(
      (pending) => pending.participantId === attachment.participantId && pending.roundId === message.roundId
    );
    if (existing) {
      if (existing.requestId !== message.requestId) {
        this.sendCatchupFailed(socket, message.requestId, message.roundId, 'timeout');
      }
      return;
    }
    if (state.pendingSyncRequests.length >= SHARED_ROOM_MAX_PARTICIPANTS) {
      this.sendCatchupFailed(socket, message.requestId, message.roundId, 'host_unavailable');
      return;
    }

    state.pendingSyncRequests.push({
      requestId: message.requestId,
      participantId: attachment.participantId,
      roundId: message.roundId,
      createdAt: now,
      expiresAt: now + SYNC_REQUEST_TIMEOUT_MS,
    });
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.send(hostSocket, {
      type: 'round.sync-request',
      requestId: message.requestId,
      roundId: message.roundId,
      participantId: attachment.participantId,
    });
  }

  private async handleHostSyncResponse(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.sync-response' }>
  ): Promise<void> {
    if (!this.requireHost(socket, attachment, message.requestId)) return;
    if (!attachment.supportsPhysicsTickCatchUp || !this.liveSockets().includes(socket)) {
      this.sendError(socket, 'unsupported_capability', 'Physics tick catch-up is not enabled', message.requestId);
      return;
    }

    const state = this.readState();
    if (!state) return;
    const pendingIndex = state.pendingSyncRequests.findIndex((pending) => pending.requestId === message.requestId);
    if (pendingIndex < 0) return;
    const pending = state.pendingSyncRequests[pendingIndex];
    const now = Date.now();

    if (now >= state.expiresAt) {
      await this.expireRoom(state);
      return;
    }

    if (now >= pending.expiresAt) {
      state.pendingSyncRequests.splice(pendingIndex, 1);
      this.writeState(state);
      await this.scheduleAlarm(state);
      this.failSyncRequest(pending, 'timeout');
      return;
    }
    if (state.status !== 'open') {
      state.pendingSyncRequests.splice(pendingIndex, 1);
      this.writeState(state);
      await this.scheduleAlarm(state);
      this.failSyncRequest(pending, 'room_closed');
      return;
    }

    const round = state.scheduledRound;
    if (
      !round ||
      round.roundId !== pending.roundId ||
      round.roundId !== message.roundId ||
      round.status !== 'running'
    ) {
      state.pendingSyncRequests.splice(pendingIndex, 1);
      this.writeState(state);
      await this.scheduleAlarm(state);
      this.failSyncRequest(pending, 'round_not_running');
      return;
    }
    if (
      message.sampledAt < pending.createdAt - SYNC_SAMPLE_MAX_FUTURE_MS ||
      message.sampledAt > now + SYNC_SAMPLE_MAX_FUTURE_MS ||
      now - message.sampledAt > SYNC_SAMPLE_MAX_AGE_MS
    ) {
      state.pendingSyncRequests.splice(pendingIndex, 1);
      this.writeState(state);
      await this.scheduleAlarm(state);
      this.failSyncRequest(pending, 'invalid_sample');
      return;
    }

    const participantExists = state.participants.some(
      (participant) => participant.participantId === pending.participantId
    );
    if (!participantExists) {
      state.pendingSyncRequests.splice(pendingIndex, 1);
      this.writeState(state);
      await this.scheduleAlarm(state);
      return;
    }
    const guestSocket = this.findGuestSocket(pending.participantId);
    if (!guestSocket) return;

    state.pendingSyncRequests.splice(pendingIndex, 1);
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.send(guestSocket, {
      type: 'round.catchup',
      requestId: pending.requestId,
      round: cloneRound(round),
      physicsTick: message.physicsTick,
      sampledAt: message.sampledAt,
      playback: { ...message.playback },
      playbackSequence: message.playbackSequence,
    });
  }

  private async handleHello(
    socket: RoomWebSocket,
    message: Extract<RoomClientMessage, { type: 'hello' }>
  ): Promise<void> {
    const currentAttachment = this.getAttachment(socket);
    if (currentAttachment.authenticated) {
      this.sendError(socket, 'already_authenticated', 'Connection is already authenticated');
      return;
    }

    // Web Crypto yields to the event loop. Resolve credentials before
    // reading the state we may subsequently modify.
    const suppliedHash =
      message.role === 'host' && message.hostToken
        ? await hashSecret(message.hostToken)
        : message.role === 'guest' && message.participantId && message.resumeToken
          ? await hashSecret(message.resumeToken)
          : null;
    const newGuest = message.role === 'guest' && message.displayName ? await this.makeGuestCredentials() : null;
    if (!this.liveSockets().includes(socket)) return;
    if (this.getAttachment(socket).authenticated) {
      this.sendError(socket, 'already_authenticated', 'Connection is already authenticated');
      return;
    }
    let state = this.readState();
    if (!state) {
      this.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    if (Date.now() >= state.expiresAt) {
      await this.expireRoom(state);
      this.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }

    // A late alarm must be reflected in the joining guest's snapshot.
    if (
      message.role === 'guest' &&
      state.scheduledRound?.status === 'scheduled' &&
      Date.now() >= state.scheduledRound.startAt
    ) {
      await this.startScheduledRoundIfDue(state, Date.now());
      state = this.readState();
      if (!state || !this.liveSockets().includes(socket)) return;
      if (this.getAttachment(socket).authenticated) {
        this.sendError(socket, 'already_authenticated', 'Connection is already authenticated');
        return;
      }
      if (Date.now() >= state.expiresAt) {
        await this.expireRoom(state);
        this.sendError(socket, 'room_expired', 'Room has expired');
        return;
      }
    }
    if (message.role === 'host') {
      await this.handleHostHello(socket, message, state, suppliedHash);
    } else {
      await this.handleGuestHello(socket, message, state, suppliedHash, newGuest);
    }
  }

  private async makeGuestCredentials(): Promise<{
    participantId: string;
    resumeToken: string;
    resumeTokenHash: string;
  }> {
    const participantId = generateToken(18);
    const resumeToken = generateToken(32);
    return { participantId, resumeToken, resumeTokenHash: await hashSecret(resumeToken) };
  }

  private async handleHostHello(
    socket: RoomWebSocket,
    message: Extract<RoomClientMessage, { type: 'hello' }>,
    state: PersistedRoomState,
    suppliedHash: string | null
  ): Promise<void> {
    if (!message.hostToken) {
      this.sendError(socket, 'invalid_host_token', 'Host credentials are required');
      return;
    }
    if (!suppliedHash || !equalSecrets(suppliedHash, state.hostTokenHash)) {
      this.sendError(socket, 'invalid_host_token', 'Host credentials are invalid');
      return;
    }
    if (state.status === 'expired') {
      this.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }
    if (state.status === 'closed') {
      this.sendError(socket, 'room_closed', 'Room is closed');
      return;
    }

    if (this.streams?.tab !== message.broadcastSession) this.disposeStreams();
    this.streams?.connected();
    this.setAttachment(socket, {
      role: 'host',
      authenticated: true,
      ...(message.broadcastSession && { broadcastSession: message.broadcastSession }),
      ...(message.supportsPhysicsTickCatchUp ? { supportsPhysicsTickCatchUp: true } : {}),
    });
    this.replaceOlderHostSockets(socket);
    // A replacement host cannot resume another tab's local preparation.
    if (state.preparation) this.releasePreparation(state);
    const now = Date.now();
    const expiryRefreshed = refreshRoomExpiry(state, now);
    if (expiryRefreshed) {
      state.revision += 1;
      state.updatedAt = now;
    }
    if (state.hostDisconnectCheckAt !== undefined) {
      state.hostDisconnectCheckAt = undefined;
      state.revision += 1;
      state.updatedAt = now;
      this.writeState(state);
      await this.scheduleAlarm(state);
    } else if (expiryRefreshed) {
      this.writeState(state);
      await this.scheduleAlarm(state);
    }
    this.send(socket, { type: 'snapshot', snapshot: this.snapshot(state) });
  }

  private async handleGuestHello(
    socket: RoomWebSocket,
    message: Extract<RoomClientMessage, { type: 'hello' }>,
    state: PersistedRoomState,
    suppliedHash: string | null,
    newGuest: { participantId: string; resumeToken: string; resumeTokenHash: string } | null
  ): Promise<void> {
    if (state.status === 'expired') {
      this.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }
    if (state.status === 'closed') {
      this.sendError(socket, 'room_closed', 'Room is not accepting guests');
      return;
    }

    if (!hasRoomSource(state.mode, 'sharing')) {
      this.sendError(socket, 'sharing_disabled', 'Sharing is turned off.');
      return;
    }

    if (message.participantId && message.resumeToken) {
      const participant = state.participants.find((candidate) => candidate.participantId === message.participantId);
      if (participant && !participant.source) {
        if (suppliedHash && equalSecrets(suppliedHash, participant.resumeTokenHash)) {
          this.setAttachment(socket, {
            role: 'guest',
            authenticated: true,
            participantId: participant.participantId,
            ...(message.supportsPhysicsTickCatchUp ? { supportsPhysicsTickCatchUp: true } : {}),
          });
          this.replaceOlderGuestSockets(socket, participant.participantId);
          const now = Date.now();
          if (refreshRoomExpiry(state, now)) {
            state.revision += 1;
            state.updatedAt = now;
            this.writeState(state);
            await this.scheduleAlarm(state);
          }
          this.send(socket, {
            type: 'joined',
            participantId: participant.participantId,
            resumeToken: message.resumeToken,
            snapshot: this.snapshot(state),
          });
          return;
        }
      }
      this.sendError(socket, 'roster_cleared', 'Your entry is no longer in the room. Join again to participate.');
      return;
    }

    if (entriesPaused(state) || !state.joinsOpen) {
      this.sendError(
        socket,
        'joins_paused',
        entriesPaused(state) ? 'Entries are paused until the round ends.' : 'QR entries are closed.'
      );
      return;
    }
    if (!message.displayName || !newGuest || !isValidRoomDisplayName(message.displayName)) {
      this.sendError(socket, 'invalid_name', 'Display name is invalid');
      return;
    }
    if (roomMarbles(state.participants) >= SHARED_ROOM_MAX_PARTICIPANTS) {
      this.sendError(socket, 'room_full', 'Room participant limit reached');
      return;
    }

    const displayName = normalizeRoomDisplayName(message.displayName);
    const displayNameKey = displayName.toLowerCase();
    if (state.participants.some((participant) => participant.displayName.toLowerCase() === displayNameKey)) {
      this.sendError(socket, 'name_duplicate', 'Display name is already in use');
      return;
    }

    const { participantId, resumeToken, resumeTokenHash } = newGuest;
    const participant: StoredMember = {
      participantId,
      displayName,
      joinedAt: Date.now(),
      order: state.nextParticipantOrder,
      resumeTokenHash,
    };
    state.nextParticipantOrder += 1;
    state.participants.push(participant);
    state.revision += 1;
    state.updatedAt = participant.joinedAt;
    refreshRoomExpiry(state, participant.joinedAt);
    this.writeState(state);
    this.setAttachment(socket, {
      role: 'guest',
      authenticated: true,
      participantId,
      ...(message.supportsPhysicsTickCatchUp ? { supportsPhysicsTickCatchUp: true } : {}),
    });
    const snapshot = this.snapshot(state);
    this.send(socket, { type: 'joined', participantId, resumeToken, snapshot });
    this.broadcastRoster(state, [participant], socket);
    if (message.avatar) this.storeAvatar(participant, message.avatar);
    await this.scheduleAlarm(state);
  }

  private storeAvatar(member: StoredMember, image: string): void {
    const { participantId, order } = member;
    this.state.storage.sql.exec(
      'INSERT OR REPLACE INTO room_avatars (seq, participantId, image, broadcast) VALUES (?, ?, ?, ?)',
      order,
      participantId,
      image,
      member.source ? 1 : 0
    );
    this.broadcast({ type: 'room.avatars', images: [{ participantId, image }] });
  }

  private syncAvatars(socket: RoomWebSocket, attachment: SocketAttachment): void {
    // The cursor belongs to the authenticated socket, not the request. A
    // subscriber cannot repeatedly request the same large initial page.
    if (!attachment.authenticated || attachment.avatarCursor === -1) return;
    const room = this.readState();
    if (!room || room.status !== 'open' || room.expiresAt <= Date.now()) return;
    if (
      attachment.role === 'guest' &&
      (!hasRoomSource(room.mode, 'sharing') ||
        !room.participants.some((member) => member.participantId === attachment.participantId))
    )
      return;
    const rows = rowsFromSqlResult(
      this.state.storage.sql.exec(
        'SELECT seq, participantId, image FROM room_avatars WHERE seq > ? ORDER BY seq LIMIT ?',
        attachment.avatarCursor ?? -1,
        AVATAR_PAGE_SIZE + 1
      )
    );
    const images: RoomAvatar[] = [];
    let bytes = 0;
    let cursor = -1;
    let more = false;
    for (const row of rows) {
      if (
        !isRecord(row) ||
        !isSafeInteger(row.seq) ||
        typeof row.participantId !== 'string' ||
        typeof row.image !== 'string'
      )
        continue;
      // Base64 data and our generated IDs are ASCII. Leave ample JSON overhead.
      if (images.length === AVATAR_PAGE_SIZE || bytes + row.image.length > SHARED_ROOM_MAX_MESSAGE_BYTES - 16384) {
        more = true;
        break;
      }
      images.push({ participantId: row.participantId, image: row.image });
      bytes += row.image.length;
      cursor = row.seq;
    }
    this.setAttachment(socket, { ...attachment, avatarCursor: more ? cursor : -1 });
    if (images.length) this.send(socket, { type: 'room.avatars', images, ...(more && { more: true as const }) });
  }

  private releasePreparation(state: PersistedRoomState): void {
    state.preparation = undefined;
    this.saveRoster(state, Date.now());
    this.broadcast({ type: 'snapshot', snapshot: this.snapshot(state) });
  }

  private hostTab() {
    for (const socket of this.liveSockets()) {
      const a = this.getAttachment(socket);
      if (a.authenticated && a.role === 'host') return a.broadcastSession;
    }
    return undefined;
  }

  private streamsFor(tab: string, state: PersistedRoomState): RoomStreams {
    if (this.streams?.tab === tab) return this.streams;
    this.disposeStreams();
    this.updateAdmission(state);
    const room = this;
    this.streams = new RoomStreams(
      tab,
      this.env,
      {
        roomCode: state.roomCode,
        get currentSnapshot() {
          return room.admission;
        },
        get status() {
          return room.streams?.tab === tab ? 'connected' : 'closed';
        },
        submitEntries: (entries, admitted, awarded) => this.applyStreamEntries(entries, admitted, awarded),
        saveProfile: (participantId, image) => {
          const targets = this.profileTargets;
          if (this.streams?.tab !== tab || !targets || targets.expiresAt <= Date.now()) return;
          // Results can arrive long after a remove/reset or a rejoin under
          // the same display name. Never match by name or by provider ID.
          const member = targets.viewers.get(participantId);
          if (member) this.storeAvatar(member, image);
        },
      },
      (notice) => {
        for (const socket of this.liveSockets()) {
          const a = this.getAttachment(socket);
          if (a.authenticated && a.role === 'host' && a.broadcastSession === tab) this.send(socket, notice);
        }
      }
    );
    return this.streams;
  }

  private disposeStreams() {
    this.streams?.dispose();
    this.streams = undefined;
    this.admission = null;
    this.profileTargets = undefined;
  }

  // Only server connectors can call this. No host-supplied identity,
  // arbitrary payment count or raw platform message crosses the wire.
  private async applyStreamEntries(
    entries: readonly BroadcastEntry[],
    admitted?: (index: number, participantId: string) => void,
    awarded?: EntryAward
  ) {
    const state = this.readState();
    const now = Date.now();
    if (
      !state ||
      state.status !== 'open' ||
      now >= state.expiresAt ||
      !hasRoomSource(state.mode, 'broadcast') ||
      entriesPaused(state)
    )
      return { added: 0, skipped: entries.length, limited: 0 };
    const previous = state.participants.slice();
    let hasReceipt = false;
    const result = admitEntries(
      state,
      entries,
      now,
      () => generateToken(18),
      (index, name, marbles) => {
        hasReceipt = true;
        awarded?.(index, name, marbles);
      }
    );
    if (result.added) {
      this.saveRoster(state, now);
      this.broadcastRoster(
        state,
        state.participants.filter((member, index) => member !== previous[index])
      );
      if (admitted && state.participants.length > previous.length) {
        // Only new accounts trigger a lookup. Raw platform IDs never enter storage.
        const byIdentity = new Map(entries.map((entry, index) => [entry.identity, index]));
        for (const member of state.participants.slice(previous.length)) {
          const index = member.source ? byIdentity.get(member.identity) : undefined;
          if (index !== undefined) admitted(index, member.participantId);
        }
      }
      await this.scheduleAlarm(state);
    } else if (hasReceipt) {
      // A zero grant only updates the bounded receipt history.
      this.writeState(state);
    }
    return result;
  }

  private revokeGuests(code: 'sharing_disabled' | 'roster_cleared'): void {
    for (const socket of this.liveSockets()) {
      if (this.getAttachment(socket).role !== 'guest') continue;
      this.setAttachment(socket, { role: 'unknown', authenticated: false });
      this.sendError(
        socket,
        code,
        code === 'sharing_disabled'
          ? 'Sharing is turned off.'
          : 'Your entry is no longer in the room. Join again to participate.'
      );
      this.safeClose(socket, 4002, code);
    }
  }

  private switchMode(state: PersistedRoomState, mode: RoomMode): void {
    if (mode === state.mode) return;
    if (hasRoomSource(mode, 'broadcast')) this.streams?.resume();
    else this.streams?.pause();
    if (!hasRoomSource(mode, 'sharing')) {
      // Turning sharing off is stronger than pausing new admissions. Revoke
      // current viewers before sending any further roster or playback updates.
      state.joinsOpen = false;
      this.revokeGuests('sharing_disabled');
    } else if (!hasRoomSource(state.mode, 'sharing')) {
      state.joinsOpen = !state.qrPaused;
    }
    state.mode = mode;
  }

  private async handleRoster(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.roster' | 'host.prepare' | 'host.release' }>
  ): Promise<void> {
    const requestId = message.type === 'host.roster' ? undefined : message.requestId;
    if (!this.requireHost(socket, attachment, requestId)) return;
    const needsEntryBoundary =
      message.type === 'host.prepare' ||
      (message.type === 'host.roster' &&
        (message.action === 'sharing' || message.action === 'standby' || typeof message.action === 'object'));
    if (needsEntryBoundary && this.streams) {
      // Resolve pending digests before taking a snapshot, then revalidate the
      // owner and re-read the room. Other WebSocket events may interleave.
      try {
        await this.streams.flush();
      } catch {
        this.sendError(socket, 'room_unavailable', 'Broadcast entries could not be confirmed.', requestId);
        return;
      }
      if (!this.liveSockets().includes(socket) || !this.requireHost(socket, this.getAttachment(socket), requestId))
        return;
    }
    const state = this.readState();
    const now = Date.now();
    if (!state || state.status !== 'open' || now >= state.expiresAt) {
      this.sendError(socket, 'room_closed', 'Room is closed', requestId);
      return;
    }
    if (state.mode === 'standby' && !(message.type === 'host.roster' && isRoomMode(message.action))) {
      this.sendError(socket, 'room_inactive', 'The room is on standby.', requestId);
      return;
    }
    if (message.type === 'host.release') {
      if (message.requestId !== state.preparation?.id) return;
      this.releasePreparation(state);
    } else {
      if (
        state.preparation ||
        state.scheduledRound?.status === 'running' ||
        state.scheduledRound?.status === 'scheduled'
      ) {
        this.sendError(socket, 'round_active', 'A round is already active', requestId);
        return;
      }
      if (message.type === 'host.prepare') {
        // The returned snapshot is the roster boundary, before recording
        // prompts or asynchronous physics initialization can intervene.
        state.preparation = {
          id: message.requestId,
          expiresAt: now + PREPARATION_TIMEOUT_MS,
          roster: roomRoster(state.participants),
        };
        if (state.scheduledRound?.status === 'cancelled') state.scheduledRound = undefined;
      } else if (isRoomMode(message.action)) {
        this.switchMode(state, message.action);
      } else if (
        typeof message.action === 'object' ||
        message.action === 'clear-broadcast' ||
        message.action === 'clear-all'
      ) {
        // Already admitted viewers remain editable when only QR sharing is active.
        if (typeof message.action === 'object') {
          const { participantId, expected, marbles } = message.action;
          const index = state.participants.findIndex((person) => person.participantId === participantId);
          const member = state.participants[index];
          if (!member?.source || member.marbles !== expected) {
            this.sendError(socket, 'stale_viewer', 'This entry changed. Check the latest count and try again.');
            return;
          }
          if (roomMarbles(state.participants) - expected + marbles > SHARED_ROOM_MAX_PARTICIPANTS) {
            this.sendError(socket, 'room_full', 'Room participant limit reached');
            return;
          }
          if (!marbles) {
            this.streams?.removeProfile(member.participantId);
            state.participants.splice(index, 1);
            this.state.storage.sql.exec('DELETE FROM room_avatars WHERE seq = ?', member.order);
          } else {
            state.participants[index] = {
              ...member,
              donationCredit: member.donationCredit ?? member.marbles - Number(member.chatJoined),
              marbles,
            };
          }
        } else {
          if (!hasRoomSource(state.mode, 'broadcast')) {
            this.sendError(socket, 'broadcast_disabled', 'Broadcast mode is off.');
            return;
          }
          // Older v6 hosts may omit a revision. Current hosts submit the
          // snapshot visible at confirmation, never a newer unseen roster.
          if (message.expectedRevision !== undefined && message.expectedRevision !== state.revision) {
            this.send(socket, { type: 'snapshot', snapshot: this.snapshot(state) });
            this.sendError(socket, 'stale_roster', 'The roster changed. Check it before resetting.');
            return;
          }
          this.streams?.clear();
          // Retain donation receipts and monotonic participant IDs after either reset.
          if (message.action === 'clear-all') {
            this.revokeGuests('roster_cleared');
            state.participants = [];
            this.state.storage.sql.exec('DELETE FROM room_avatars');
          } else {
            state.participants = state.participants.filter((member) => !member.source);
            this.state.storage.sql.exec('DELETE FROM room_avatars WHERE broadcast = 1');
          }
        }
      } else if (message.action === 'next' || message.action === 'pause') {
        state.roundEntryPolicy = message.action;
      } else {
        if (!hasRoomSource(state.mode, 'sharing')) {
          this.sendError(socket, 'sharing_disabled', 'Sharing is turned off.');
          return;
        }
        state.joinsOpen = message.action === 'open-qr';
        state.qrPaused = !state.joinsOpen;
      }
      this.saveRoster(state, now);
      this.broadcast({ type: 'snapshot', snapshot: this.snapshot(state) });
    }
    await this.scheduleAlarm(state);
  }

  private saveRoster(state: PersistedRoomState, now: number): void {
    state.revision++;
    state.updatedAt = now;
    refreshRoomExpiry(state, now);
    this.writeState(state);
  }

  private async handleSchedule(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.schedule' }>
  ): Promise<void> {
    if (!this.requireHost(socket, attachment, message.requestId)) return;
    const state = this.readState();
    if (!state) {
      this.sendError(socket, 'room_not_found', 'Room was not found', message.requestId);
      return;
    }
    if (Date.now() >= state.expiresAt) {
      await this.expireRoom(state);
      this.sendError(socket, 'room_expired', 'Room has expired', message.requestId);
      return;
    }
    if (state.status !== 'open' || state.mode === 'standby') {
      this.sendError(socket, 'room_closed', 'Room is closed', message.requestId);
      return;
    }
    if (state.scheduledRound?.status === 'scheduled' || state.scheduledRound?.status === 'running') {
      this.sendError(socket, 'round_active', 'A round is already active', message.requestId);
      return;
    }

    if (
      message.preparationId !== state.preparation?.id ||
      (state.preparation && state.preparation.expiresAt <= Date.now())
    ) {
      this.sendError(socket, 'preparation_expired', 'The shared round could not be prepared', message.requestId);
      return;
    }
    const replay = validateRoomReplay(message.replay);
    if (!replay) {
      this.sendError(socket, 'invalid_replay', 'Replay descriptor is invalid', message.requestId);
      return;
    }
    const frozen = state.preparation?.roster;
    if (
      frozen &&
      (frozen.length !== replay.participants.length ||
        frozen.some((name, index) => name !== replay.participants[index]))
    ) {
      this.sendError(socket, 'roster_mismatch', 'The shared round could not be prepared', message.requestId);
      return;
    }

    const now = Date.now();
    const sequence = state.nextSequence + 1;
    const round: PersistedScheduledRound = {
      roundId: `r-${sequence}-${generateToken(9)}`,
      sequence,
      replay: cloneReplay(replay),
      startAt: now + SHARED_ROOM_START_LEAD_MS,
      status: 'scheduled',
      playback: { ...message.playback },
      playbackEffectiveAt: now + SHARED_ROOM_START_LEAD_MS,
      playbackSequence: 0,
    };
    state.nextSequence = sequence;
    state.preparation = undefined;
    state.scheduledRound = round;
    state.revision += 1;
    state.updatedAt = now;
    refreshRoomExpiry(state, now);
    state.hostDisconnectCheckAt = undefined;
    this.writeState(state);
    await this.scheduleAlarm(state);

    this.broadcast({ type: 'round.scheduled', requestId: message.requestId, round: cloneRound(round) });
    this.broadcast({ type: 'snapshot', snapshot: this.snapshot(state) });
  }

  private async handlePlaybackControl(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.playback-control' }>
  ): Promise<void> {
    if (!this.requireHost(socket, attachment)) return;
    const state = this.readState();
    if (!state) {
      this.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    const now = Date.now();
    if (now >= state.expiresAt) {
      await this.expireRoom(state);
      this.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }

    const round = state.scheduledRound;
    if (!round || round.roundId !== message.roundId) {
      this.sendError(socket, 'round_not_found', 'Round was not found');
      return;
    }
    if (round.status !== 'scheduled' && round.status !== 'running') {
      this.sendError(socket, 'round_not_active', 'Round is not active');
      return;
    }

    const playback = validateSharedPlaybackState({ ...round.playback, ...message.playback });
    if (!playback) {
      this.sendError(socket, 'invalid_playback', 'Playback state is invalid');
      return;
    }
    if (playback.speed === round.playback.speed && playback.fastForward === round.playback.fastForward) return;

    const effectiveAt = Math.max(now + SHARED_ROOM_CONTROL_LEAD_MS, round.startAt);
    round.playback = playback;
    round.playbackEffectiveAt = effectiveAt;
    round.playbackSequence += 1;
    state.revision += 1;
    state.updatedAt = now;
    refreshRoomExpiry(state, now);
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.broadcast({
      type: 'round.playback-control',
      roundId: round.roundId,
      controlSequence: round.playbackSequence,
      effectiveAt,
      playback: { ...playback },
    });
  }

  private async handleResult(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.result' }>
  ): Promise<void> {
    if (!this.requireHost(socket, attachment, message.requestId)) return;
    const state = this.readState();
    if (!state) {
      this.sendError(socket, 'room_not_found', 'Room was not found', message.requestId);
      return;
    }
    if (Date.now() >= state.expiresAt) {
      await this.expireRoom(state);
      this.sendError(socket, 'room_expired', 'Room has expired', message.requestId);
      return;
    }

    const round = state.scheduledRound;
    if (!round || round.roundId !== message.roundId) {
      this.sendError(socket, 'round_not_found', 'Round was not found', message.requestId);
      return;
    }
    if (round.status === 'finished' && state.lastResult?.roundId === message.roundId) {
      this.send(socket, { type: 'snapshot', snapshot: this.snapshot(state) });
      return;
    }
    if (round.status !== 'running') {
      this.sendError(socket, 'round_not_running', 'Round is not running', message.requestId);
      return;
    }
    if (!message.winners.every((winner) => isBoundedString(winner, SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH))) {
      this.sendError(socket, 'invalid_winners', 'Winner list is invalid', message.requestId);
      return;
    }

    const result: RoomRoundResult = {
      roundId: round.roundId,
      winners: message.winners.slice(),
      reportedAt: Date.now(),
    };
    round.status = 'finished';
    this.failPendingSyncRequests(state, (pending) => pending.roundId === round.roundId, 'round_not_running');
    state.lastResult = result;
    state.revision += 1;
    state.updatedAt = result.reportedAt;
    refreshRoomExpiry(state, result.reportedAt);
    state.hostDisconnectCheckAt = undefined;
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.broadcast({ type: 'round.result', result: cloneResult(result), snapshot: this.snapshot(state) });
  }

  private async handleCancel(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.cancel' }>
  ): Promise<void> {
    if (!this.requireHost(socket, attachment)) return;
    const state = this.readState();
    if (!state) {
      this.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    if (Date.now() >= state.expiresAt) {
      await this.expireRoom(state);
      this.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }
    if (!state.scheduledRound || state.scheduledRound.roundId !== message.roundId) {
      this.sendError(socket, 'round_not_found', 'Round was not found');
      return;
    }
    if (state.scheduledRound.status === 'cancelled') {
      this.send(socket, { type: 'snapshot', snapshot: this.snapshot(state) });
      return;
    }
    if (state.scheduledRound.status === 'finished') {
      this.sendError(socket, 'round_not_active', 'Round is already finished');
      return;
    }
    await this.cancelRound(state, message.roundId, 'host_cancelled');
  }

  private async handleClose(socket: RoomWebSocket, attachment: SocketAttachment): Promise<void> {
    if (!this.requireHost(socket, attachment)) return;
    const state = this.readState();
    if (!state) {
      this.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    if (state.status === 'expired') {
      this.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }
    if (state.status === 'closed') {
      this.send(socket, { type: 'snapshot', snapshot: this.snapshot(state) });
      return;
    }

    const now = Date.now();
    this.disposeStreams();
    this.state.storage.sql.exec('DELETE FROM room_avatars');
    state.status = 'closed';
    state.preparation = undefined;
    state.joinsOpen = false;
    if (state.scheduledRound?.status === 'scheduled' || state.scheduledRound?.status === 'running') {
      state.scheduledRound.status = 'cancelled';
    }
    this.failPendingSyncRequests(state, () => true, 'room_closed');
    state.revision += 1;
    state.updatedAt = now;
    state.hostDisconnectCheckAt = undefined;
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.broadcast({ type: 'room.closed', reason: 'host_closed', snapshot: this.snapshot(state) });
    for (const connectedSocket of this.liveSockets()) this.safeClose(connectedSocket, 4002, 'room closed');
  }

  private async handleLeave(socket: RoomWebSocket, attachment: SocketAttachment): Promise<void> {
    if (!attachment.authenticated || attachment.role !== 'guest' || !attachment.participantId) {
      this.sendError(socket, 'not_authenticated', 'Guest authentication is required');
      return;
    }
    const state = this.readState();
    if (!state) {
      this.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    const participantIndex = state.participants.findIndex(
      (participant) => participant.participantId === attachment.participantId
    );
    if (participantIndex < 0) {
      this.setAttachment(socket, { role: 'guest', authenticated: false });
      this.safeClose(socket, 1000, 'left');
      return;
    }

    this.state.storage.sql.exec('DELETE FROM room_avatars WHERE seq = ?', state.participants[participantIndex].order);
    state.participants.splice(participantIndex, 1);
    this.failPendingSyncRequests(
      state,
      (pending) => pending.participantId === attachment.participantId,
      'round_not_running'
    );
    state.revision += 1;
    state.updatedAt = Date.now();
    refreshRoomExpiry(state, state.updatedAt);
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.setAttachment(socket, { role: 'guest', authenticated: false });
    this.broadcast({ type: 'snapshot', snapshot: this.snapshot(state) });
    this.safeClose(socket, 1000, 'left');
  }

  private async cancelRound(state: PersistedRoomState, roundId: string, reason: string): Promise<void> {
    const round = state.scheduledRound;
    if (!round || round.roundId !== roundId) return;
    if (round.status !== 'scheduled' && round.status !== 'running') return;

    round.status = 'cancelled';
    this.failPendingSyncRequests(state, (pending) => pending.roundId === roundId, 'round_not_running');
    state.revision += 1;
    state.updatedAt = Date.now();
    refreshRoomExpiry(state, state.updatedAt);
    state.hostDisconnectCheckAt = undefined;
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.broadcast({
      type: 'round.cancelled',
      roundId,
      reason,
      snapshot: this.snapshot(state),
    });
  }

  private async expireRoom(state: PersistedRoomState): Promise<void> {
    if (state.status === 'expired') return;
    this.disposeStreams();
    state.status = 'expired';
    state.preparation = undefined;
    state.joinsOpen = false;
    if (state.scheduledRound?.status === 'scheduled' || state.scheduledRound?.status === 'running') {
      state.scheduledRound.status = 'cancelled';
    }
    this.failPendingSyncRequests(state, () => true, 'room_closed');
    state.revision += 1;
    state.updatedAt = Date.now();
    state.hostDisconnectCheckAt = undefined;
    this.writeState(state);
    this.broadcast({ type: 'room.closed', reason: 'expired', snapshot: this.snapshot(state) });
    for (const connectedSocket of this.liveSockets()) this.safeClose(connectedSocket, 4002, 'room expired');

    try {
      this.deleteState();
      if (this.state.storage.deleteAlarm) await this.state.storage.deleteAlarm();
    } catch {
      this.writeState(state);
    }
  }

  private failPendingSyncRequests(
    state: PersistedRoomState,
    shouldFail: (pending: PersistedSyncRequest) => boolean,
    reason: SharedRoomSyncFailureReason
  ): void {
    const failed = state.pendingSyncRequests.filter(shouldFail);
    if (failed.length === 0) return;
    state.pendingSyncRequests = state.pendingSyncRequests.filter((pending) => !shouldFail(pending));
    for (const pending of failed) this.failSyncRequest(pending, reason);
  }

  private failSyncRequest(pending: PersistedSyncRequest, reason: SharedRoomSyncFailureReason): void {
    const guestSocket = this.findGuestSocket(pending.participantId);
    if (!guestSocket) return;
    this.sendCatchupFailed(guestSocket, pending.requestId, pending.roundId, reason);
  }

  private sendCatchupFailed(
    socket: RoomWebSocket,
    requestId: string,
    roundId: string,
    reason: SharedRoomSyncFailureReason
  ): void {
    const attachment = this.getAttachment(socket);
    if (
      !attachment.authenticated ||
      attachment.role !== 'guest' ||
      !attachment.participantId ||
      !attachment.supportsPhysicsTickCatchUp ||
      !(SHARED_ROOM_SYNC_FAILURE_REASONS as readonly string[]).includes(reason)
    ) {
      return;
    }
    this.send(socket, { type: 'round.catchup-failed', requestId, roundId, reason });
  }

  private findCatchUpCapableHost(): RoomWebSocket | undefined {
    return this.liveSockets().find((socket) => {
      const attachment = this.getAttachment(socket);
      return attachment.authenticated && attachment.role === 'host' && attachment.supportsPhysicsTickCatchUp;
    });
  }

  private findGuestSocket(participantId: string): RoomWebSocket | undefined {
    return this.liveSockets().find((socket) => {
      const attachment = this.getAttachment(socket);
      return (
        attachment.authenticated &&
        attachment.role === 'guest' &&
        attachment.participantId === participantId &&
        attachment.supportsPhysicsTickCatchUp
      );
    });
  }

  private async scheduleAlarm(state: PersistedRoomState): Promise<void> {
    const alarmTimes = [state.expiresAt];
    if (state.preparation) alarmTimes.push(state.preparation.expiresAt);
    if (state.scheduledRound?.status === 'scheduled') alarmTimes.push(state.scheduledRound.startAt);
    if (state.hostDisconnectCheckAt !== undefined) alarmTimes.push(state.hostDisconnectCheckAt);
    for (const pending of state.pendingSyncRequests) alarmTimes.push(pending.expiresAt);

    const nextAlarm = Math.min(...alarmTimes);
    await this.state.storage.setAlarm(Math.max(Date.now() + 1, nextAlarm));
  }

  private async startScheduledRoundIfDue(state: PersistedRoomState, now: number): Promise<void> {
    const round = state.scheduledRound;
    if (!round || round.status !== 'scheduled' || now < round.startAt) return;
    if (!this.isHostConnected()) {
      await this.cancelRound(state, round.roundId, 'host_unavailable');
      return;
    }

    round.status = 'running';
    state.revision += 1;
    state.updatedAt = now;
    state.hostDisconnectCheckAt = undefined;
    this.writeState(state);
    await this.scheduleAlarm(state);
    this.broadcast({ type: 'round.started', round: cloneRound(round) });
    this.broadcast({ type: 'snapshot', snapshot: this.snapshot(state) });
  }

  private snapshot(state: PersistedRoomState): RoomSnapshot {
    return {
      protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
      roomCode: state.roomCode,
      revision: state.revision,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      expiresAt: state.expiresAt,
      status: state.status,
      mode: state.mode,
      joinsOpen: state.joinsOpen,
      roundEntryPolicy: state.roundEntryPolicy,
      ...(state.preparation && { preparation: { id: state.preparation.id } }),
      participants: state.participants.map(publicMember).sort((left, right) => left.order - right.order),
      ...(state.scheduledRound ? { scheduledRound: cloneRound(state.scheduledRound) } : {}),
      ...(state.lastResult ? { lastResult: cloneResult(state.lastResult) } : {}),
    };
  }

  private broadcastRoster(state: PersistedRoomState, members: StoredMember[], except?: RoomWebSocket) {
    this.broadcast(
      {
        type: 'roster.update',
        roomCode: state.roomCode,
        revision: state.revision,
        updatedAt: state.updatedAt,
        expiresAt: state.expiresAt,
        people: state.participants.length,
        marbles: roomMarbles(state.participants),
        members: members.map(publicMember).sort((a, b) => a.order - b.order),
      },
      except
    );
  }

  private send(socket: RoomWebSocket, message: RoomServerMessage): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // A socket can disappear between getWebSockets() and send().
    }
  }

  private sendError(socket: RoomWebSocket, code: string, message: string, requestId?: string): void {
    const error: RoomServerMessage = requestId
      ? { type: 'error', code, message, requestId }
      : { type: 'error', code, message };
    this.send(socket, error);
  }

  private broadcast(message: RoomServerMessage, except?: RoomWebSocket): void {
    const payload = JSON.stringify(message);
    for (const socket of this.liveSockets()) {
      const attachment = this.getAttachment(socket);
      if (socket === except || !attachment.authenticated) continue;
      if (message.type === 'room.avatars' && attachment.avatarCursor === undefined) continue;
      try {
        socket.send(payload);
      } catch {
        // A disconnected peer must not interrupt the remaining recipients.
      }
    }
  }

  private liveSockets(): RoomWebSocket[] {
    try {
      return this.state
        .getWebSockets(ROOM_TAG)
        .filter((socket) => socket.readyState === undefined || socket.readyState === 1);
    } catch {
      return [];
    }
  }

  private isHostConnected(): boolean {
    return this.liveSockets().some((socket) => {
      const attachment = this.getAttachment(socket);
      return attachment.authenticated && attachment.role === 'host';
    });
  }

  private replaceOlderHostSockets(current: RoomWebSocket): void {
    for (const socket of this.liveSockets()) {
      if (socket === current) continue;
      const attachment = this.getAttachment(socket);
      if (attachment.authenticated && attachment.role === 'host') {
        this.setAttachment(socket, { role: 'unknown', authenticated: false });
        this.safeClose(socket, 4001, 'replaced');
      }
    }
  }

  private replaceOlderGuestSockets(current: RoomWebSocket, participantId: string): void {
    for (const socket of this.liveSockets()) {
      if (socket === current) continue;
      const attachment = this.getAttachment(socket);
      if (attachment.authenticated && attachment.role === 'guest' && attachment.participantId === participantId) {
        this.safeClose(socket, 4001, 'replaced');
      }
    }
  }

  private requireHost(socket: RoomWebSocket, attachment: SocketAttachment, requestId?: string): boolean {
    if (attachment.authenticated && attachment.role === 'host') return true;
    this.sendError(socket, 'not_authenticated', 'Host authentication is required', requestId);
    return false;
  }

  private setAttachment(socket: RoomWebSocket, attachment: SocketAttachment): void {
    const copy: SocketAttachment = {
      role: attachment.role,
      authenticated: attachment.authenticated,
      ...(attachment.avatarCursor !== undefined && { avatarCursor: attachment.avatarCursor }),
      ...(attachment.broadcastSession && { broadcastSession: attachment.broadcastSession }),
      ...(attachment.participantId ? { participantId: attachment.participantId } : {}),
      ...(attachment.supportsPhysicsTickCatchUp ? { supportsPhysicsTickCatchUp: true } : {}),
    };
    this.attachments.set(socket, copy);
    try {
      socket.serializeAttachment?.({ ...copy, protocolVersion: SHARED_ROOM_PROTOCOL_VERSION });
    } catch {
      // The fallback is used by local test doubles without hibernation methods.
    }
  }

  private getAttachment(socket: RoomWebSocket): SocketAttachment {
    const cached = this.attachments.get(socket);
    if (cached) return cached;
    try {
      if (socket.deserializeAttachment) {
        const serialized = socket.deserializeAttachment();
        if (serialized !== undefined) {
          // A hibernated connection can outlive the code that authorized it.
          // Only a fresh hello may authenticate a socket from an older build.
          if (
            isRecord(serialized) &&
            serialized.authenticated &&
            serialized.protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION
          ) {
            this.setAttachment(socket, { role: 'unknown', authenticated: false });
            this.sendError(socket, 'protocol_mismatch', ROOM_VERSION_ERROR);
            this.safeClose(socket, 4003, 'room version changed');
            return { role: 'unknown', authenticated: false };
          }
          const attachment = attachmentRole(serialized);
          this.attachments.set(socket, attachment);
          return attachment;
        }
      }
    } catch {
      // Fall through to the local fallback for a socket without a readable attachment.
    }
    return { role: 'unknown', authenticated: false };
  }

  private safeClose(socket: RoomWebSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // The socket is already closed.
    }
  }
}
