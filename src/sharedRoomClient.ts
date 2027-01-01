import type { StreamControl, StreamNotice } from './broadcast/control';
import type { Platform } from './broadcast/platforms';
import {
  applyRosterUpdate,
  hasRoomSource,
  normalizeRoomDisplayName,
  parseRoomServerMessage,
  type ReplayDescriptor,
  ROOM_VERSION_ERROR,
  type RoomParticipant,
  type RoomRosterAction,
  type RoomServerMessage,
  type RoomSnapshot,
  type RoomSource,
  type ScheduledRound,
  SHARED_ROOM_PROTOCOL_VERSION,
  type SharedPlaybackPatch,
  type SharedPlaybackState,
  type SharedRoomSyncFailureReason,
} from './sharedRoomProtocol';
import { readLocalStorage, writeLocalStorage } from './utils/storage';

const QR_ENTRY_PREFERENCE = 'mbr_qr_entries';
const ROUND_ENTRY_PREFERENCE = 'mbr_round_entries';

export type SharedRoomRole = 'host' | 'guest';
export type SharedRoomConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'error';

export type SharedRoomClientEvent =
  | (Extract<RoomServerMessage, { type: 'room.avatars' }> & { nextPage?: () => void })
  | StreamNotice
  | Readonly<{ type: 'qr.join'; displayName: string }>
  | Readonly<{ type: 'broadcast.sync'; ids: readonly string[] }>
  | Readonly<{ type: 'snapshot'; snapshot: RoomSnapshot }>
  | Readonly<{ type: 'joined'; participantId: string; snapshot: RoomSnapshot }>
  | Readonly<{ type: 'scheduled'; requestId: string; round: ScheduledRound }>
  | Readonly<{ type: 'started'; round: ScheduledRound }>
  | Readonly<{
      type: 'playback-control';
      roundId: string;
      controlSequence: number;
      effectiveAt: number;
      playback: SharedPlaybackState;
    }>
  | Readonly<{ type: 'sync-request'; requestId: string; roundId: string; participantId: string }>
  | Readonly<{
      type: 'catchup';
      requestId: string;
      round: ScheduledRound;
      physicsTick: number;
      sampledAt: number;
      playback: SharedPlaybackState;
      playbackSequence: number;
    }>
  | Readonly<{ type: 'catchup-failed'; requestId: string; roundId: string; reason: SharedRoomSyncFailureReason }>
  | Readonly<{ type: 'result'; result: RoomSnapshot['lastResult']; snapshot: RoomSnapshot }>
  | Readonly<{ type: 'cancelled'; roundId: string; reason: string; snapshot: RoomSnapshot }>
  | Readonly<{ type: 'closed'; reason: string; snapshot: RoomSnapshot }>
  | Readonly<{ type: 'error'; code: string; message: string }>
  | Readonly<{ type: 'connection'; status: SharedRoomConnectionStatus }>;

type PendingSchedule = {
  resolve: (round: ScheduledRound) => void;
  reject: (error: Error) => void;
};

const ROOM_REQUEST_TIMEOUT_MS = 15_000;
const HOST_TOKEN_PREFIX = 'mbr_shared_room_host:';
const HOST_ROOM_CODE_KEY = 'mbr_shared_room_host_code';
const GUEST_SESSION_PREFIX = 'mbr_shared_room_guest:';

function readSession(key: string): string | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Session storage is an optional reconnect convenience. The live socket
    // remains usable when a privacy mode blocks it.
  }
}

function removeSession(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Ignore storage failures while leaving a room.
  }
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let value = '';
  for (const byte of bytes) value += byte.toString(16).padStart(2, '0');
  return `${prefix}-${value}`;
}

function roomStorageKey(roomCode: string): string {
  return `${GUEST_SESSION_PREFIX}${roomCode}`;
}

export function getRoomCodeFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const value = new URLSearchParams(window.location.search).get('room');
  return value ? normalizeRoomCode(value) || null : null;
}

export function normalizeRoomCode(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

export function createRoomJoinUrl(roomCode: string): string {
  const url = new URL('/join', window.location.origin);
  url.searchParams.set('room', normalizeRoomCode(roomCode));
  return url.toString();
}

export function createRoomPlaybackUrl(roomCode: string): string {
  const url = new URL('/', window.location.origin);
  url.searchParams.set('room', normalizeRoomCode(roomCode));
  return url.toString();
}

export function getStoredGuestSession(
  roomCode: string
): Readonly<{ participantId: string; resumeToken: string }> | null {
  const raw = readSession(roomStorageKey(roomCode));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { participantId?: unknown; resumeToken?: unknown };
    if (typeof parsed.participantId !== 'string' || typeof parsed.resumeToken !== 'string') return null;
    return { participantId: parsed.participantId, resumeToken: parsed.resumeToken };
  } catch {
    return null;
  }
}

export class SharedRoomClient extends EventTarget {
  public readonly roomCode: string;
  public readonly role: SharedRoomRole;
  private readonly hostToken: string | null;
  private participantId: string | null;
  private resumeToken: string | null;
  private displayName: string | null;
  private avatar?: string;
  private watchingAvatars = false;
  private socket: WebSocket | null = null;
  private connectionStatus: SharedRoomConnectionStatus = 'idle';
  private connectPromise: Promise<void> | null = null;
  private connectReject: ((error: Error) => void) | null = null;
  private reconnectTimer: number | null = null;
  private disposed = false;
  private sawSnapshot = false;
  private snapshot: RoomSnapshot | null = null;
  private rosterTimer: number | null = null;
  private readonly pendingSchedules = new Map<string, PendingSchedule>();
  private pendingPreparation: {
    id: string;
    resolve: (value: RoomSnapshot) => void;
    reject: (error: Error) => void;
  } | null = null;
  // Fresh on reload or host replacement. Only this tab may resume its streams.
  private readonly broadcastSession: string | undefined;
  private pendingResult: { roundId: string; winners: string[]; sentTo: WebSocket | null } | null = null;
  private pingTimer: number | null = null;
  private offsetSamples: { roundTrip: number; offset: number }[] = [];
  private serverClockOffsetMs = 0;

  private constructor(roomCode: string, role: SharedRoomRole, hostToken: string | null, displayName: string | null) {
    super();
    this.roomCode = roomCode;
    this.role = role;
    this.hostToken = hostToken;
    this.broadcastSession = role === 'host' ? crypto.randomUUID().replace(/-/g, '') : undefined;
    const stored = role === 'guest' ? getStoredGuestSession(roomCode) : null;
    this.participantId = stored?.participantId ?? null;
    this.resumeToken = stored?.resumeToken ?? null;
    this.displayName = displayName;
  }

  public static async createHost(mode: RoomSource = 'sharing'): Promise<SharedRoomClient> {
    const params = new URLSearchParams({ mode });
    // Set the admission policy before the room can receive its first join.
    if (readLocalStorage(QR_ENTRY_PREFERENCE) === 'close-qr') params.set('qr', 'closed');
    if (readLocalStorage(ROUND_ENTRY_PREFERENCE) === 'pause') params.set('entries', 'pause');
    const response = await fetch(`/api/rooms?${params}`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    const body = (await response.json().catch(() => null)) as {
      protocolVersion?: unknown;
      roomCode?: unknown;
      hostToken?: unknown;
    } | null;
    if (response.ok && body && body.protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION) {
      throw new Error(ROOM_VERSION_ERROR);
    }
    if (!response.ok || !body || typeof body.roomCode !== 'string' || typeof body.hostToken !== 'string') {
      throw new Error('Shared room could not be created');
    }
    writeSession(`${HOST_TOKEN_PREFIX}${body.roomCode}`, body.hostToken);
    writeSession(HOST_ROOM_CODE_KEY, body.roomCode);
    const client = new SharedRoomClient(body.roomCode, 'host', body.hostToken, null);
    try {
      await client.connect();
      return client;
    } catch (error) {
      client.disconnect();
      throw error;
    }
  }

  public static forGuest(roomCode: string): SharedRoomClient {
    return new SharedRoomClient(roomCode, 'guest', null, null);
  }

  public static restoreHost(): SharedRoomClient | null {
    const roomCode = readSession(HOST_ROOM_CODE_KEY);
    if (!roomCode) return null;
    const hostToken = readSession(`${HOST_TOKEN_PREFIX}${roomCode}`);
    return hostToken ? new SharedRoomClient(roomCode, 'host', hostToken, null) : null;
  }

  public get status(): SharedRoomConnectionStatus {
    return this.connectionStatus;
  }

  public get currentSnapshot(): RoomSnapshot | null {
    return this.snapshot;
  }

  public get currentParticipantId(): string | null {
    return this.participantId;
  }

  public get currentDisplayName(): string | null {
    return this.displayName;
  }

  public setGuestDisplayName(value: string): void {
    this.displayName = normalizeRoomDisplayName(value);
  }

  public async connect(): Promise<void> {
    if (this.disposed) throw new Error('Shared room client is closed');
    if (this.connectPromise) return this.connectPromise;
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.setStatus(this.snapshot ? 'reconnecting' : 'connecting');
    let timeout: number | undefined;
    const connection = new Promise<void>((resolve, reject) => {
      this.connectReject = reject;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(
        `${protocol}//${window.location.host}/api/rooms/${encodeURIComponent(this.roomCode)}/ws`
      );
      this.socket = socket;
      this.sawSnapshot = false;

      timeout = window.setTimeout(() => {
        if (this.socket !== socket || this.sawSnapshot) return;
        reject(new Error('Shared room connection timed out'));
        socket.close(4000, 'connection timeout');
      }, ROOM_REQUEST_TIMEOUT_MS);
      socket.addEventListener('open', () => {
        if (this.socket !== socket) return;
        try {
          this.sendHello();
          this.startClockSync();
        } catch (error) {
          reject(error);
          socket.close(4000, 'connection failed');
        }
      });
      socket.addEventListener('message', (event) => {
        if (this.socket !== socket) return;
        this.handleMessage(event.data, resolve, reject);
      });
      socket.addEventListener('error', () => {
        if (this.socket !== socket) return;
        if (!this.sawSnapshot) reject(new Error('Shared room connection failed'));
        this.setStatus('error');
      });
      socket.addEventListener('close', (event) => {
        // Events from a superseded socket must not affect the current one.
        if (this.socket !== socket) return;
        this.stopClockSync();
        this.socket = null;
        this.connectReject = null;
        reject(new Error('Shared room connection closed'));
        this.rejectPendingSchedules(new Error('Shared room disconnected'));
        this.sawSnapshot = false;
        if (event.code === 4001) {
          this.disposed = true;
          this.setStatus('closed');
          this.emit({ type: 'error', code: 'connection_replaced', message: 'This room session was opened elsewhere' });
          return;
        }
        if (this.disposed) {
          this.setStatus('closed');
          return;
        }
        this.setStatus('reconnecting');
        this.scheduleReconnect();
      });
    });
    const promise = connection.finally(() => {
      window.clearTimeout(timeout);
      if (this.connectPromise === promise) {
        this.connectPromise = null;
        this.connectReject = null;
      }
    });
    this.connectPromise = promise;
    return promise;
  }

  public disconnect(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopClockSync();
    this.pendingResult = null;
    this.connectReject?.(new Error('Shared room disconnected'));
    this.connectReject = null;
    this.socket?.close();
    this.socket = null;
    if (this.role === 'host') {
      removeSession(HOST_ROOM_CODE_KEY);
      removeSession(`${HOST_TOKEN_PREFIX}${this.roomCode}`);
    }
    this.rejectPendingSchedules(new Error('Shared room disconnected'));
    this.setStatus('closed');
  }

  public async join(displayName: string, avatar?: string): Promise<void> {
    const normalized = normalizeRoomDisplayName(displayName);
    if (!normalized) throw new Error('Enter a valid participant name');
    this.displayName = normalized;
    this.avatar = avatar;
    try {
      await this.connect();
    } finally {
      this.avatar = undefined;
    }
  }

  public async prepareRoster(): Promise<RoomSnapshot> {
    if (this.role !== 'host' || this.status !== 'connected' || this.pendingPreparation)
      throw new Error('The shared round could not be prepared');
    const id = randomId('prepare');
    const timer = window.setTimeout(() => {
      if (this.pendingPreparation?.id === id)
        this.pendingPreparation.reject(new Error('The shared round could not be prepared'));
    }, ROOM_REQUEST_TIMEOUT_MS);
    try {
      return await new Promise<RoomSnapshot>((resolve, reject) => {
        this.pendingPreparation = { id, resolve, reject };
        this.send({ type: 'host.prepare', requestId: id });
      });
    } catch (error) {
      this.releaseRoster(id);
      throw error;
    } finally {
      window.clearTimeout(timer);
      this.pendingPreparation = null;
    }
  }

  public releaseRoster(id: string): void {
    try {
      if (this.status === 'connected') this.send({ type: 'host.release', requestId: id });
    } catch {
      // A disconnect or an expired preparation also releases the server lock.
    }
  }

  public async scheduleRound(
    replay: ReplayDescriptor,
    playback: SharedPlaybackState,
    preparationId?: string
  ): Promise<ScheduledRound> {
    await this.connect();
    const requestId = randomId('schedule');
    const timeout = window.setTimeout(() => {
      const request = this.pendingSchedules.get(requestId);
      if (!request) return;
      this.pendingSchedules.delete(requestId);
      request.reject(new Error('Shared round scheduling timed out'));
      // Reauthenticate to reconcile a schedule whose acknowledgement was lost.
      this.socket?.close(4000, 'schedule timeout');
    }, ROOM_REQUEST_TIMEOUT_MS);
    const promise = new Promise<ScheduledRound>((resolve, reject) => {
      this.pendingSchedules.set(requestId, { resolve, reject });
    });
    try {
      this.send({ type: 'host.schedule', requestId, replay, playback, preparationId });
    } catch (error) {
      const pending = this.pendingSchedules.get(requestId);
      this.pendingSchedules.delete(requestId);
      pending?.reject(error instanceof Error ? error : new Error('Shared room is not connected'));
    }
    return promise.finally(() => window.clearTimeout(timeout));
  }

  private rejectPendingSchedules(error: Error): void {
    this.pendingPreparation?.reject(error);
    this.pendingPreparation = null;
    for (const pending of this.pendingSchedules.values()) pending.reject(error);
    this.pendingSchedules.clear();
  }

  // Only game views subscribe. The short-lived join form needs no photos.
  public watchAvatars(): void {
    if (this.watchingAvatars) return;
    this.watchingAvatars = true;
    if (this.sawSnapshot && this.status === 'connected') this.send({ type: 'avatar.sync' });
  }

  public changeRoster(action: RoomRosterAction, expectedRevision?: number): void {
    if (this.role !== 'host' || this.status !== 'connected') return;
    this.send({ type: 'host.roster', action, expectedRevision });
    if (action === 'pause' || action === 'next') writeLocalStorage(ROUND_ENTRY_PREFERENCE, action);
    if (action === 'open-qr' || action === 'close-qr') writeLocalStorage(QR_ENTRY_PREFERENCE, action);
  }

  public controlStream(message: StreamControl): boolean {
    if (
      this.disposed ||
      this.role !== 'host' ||
      this.status !== 'connected' ||
      (message.action !== 'stop' && !hasRoomSource(this.snapshot?.mode, 'broadcast'))
    )
      return false;
    try {
      this.send(message);
      return true;
    } catch {
      return false;
    }
  }

  public async streamRequest(
    platform: Platform,
    action: 'authorize' | 'remember' | 'restore',
    data: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Response> {
    if (
      this.disposed ||
      !this.hostToken ||
      !this.broadcastSession ||
      this.status !== 'connected' ||
      !hasRoomSource(this.snapshot?.mode, 'broadcast')
    )
      throw new Error('Host access required');
    return fetch(`/api/rooms/${encodeURIComponent(this.roomCode)}/broadcast/${platform}/${action}`, {
      method: 'POST',
      redirect: 'error',
      mode: 'same-origin',
      cache: 'no-store',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.hostToken}`,
        'X-Room-Session': this.broadcastSession,
      },
      body: JSON.stringify(data),
    });
  }

  public requestPlaybackControl(roundId: string, playback: SharedPlaybackPatch): boolean {
    try {
      this.send({ type: 'host.playback-control', roundId, playback });
      return true;
    } catch (error) {
      this.emit({
        type: 'error',
        code: 'connection_lost',
        message: error instanceof Error ? error.message : 'Shared room connection was lost',
      });
      return false;
    }
  }

  public reportResult(roundId: string, winners: readonly string[]): void {
    if (this.role !== 'host' || this.disposed || this.pendingResult?.roundId === roundId) return;
    this.pendingResult = { roundId, winners: [...winners], sentTo: null };
    this.flushPendingResult();
  }

  private flushPendingResult(): void {
    const pending = this.pendingResult;
    if (!pending || !this.sawSnapshot || !this.snapshot) return;
    const round = this.snapshot.scheduledRound;
    if (
      this.snapshot.status !== 'open' ||
      round?.roundId !== pending.roundId ||
      round.status === 'cancelled' ||
      round.status === 'finished'
    ) {
      this.pendingResult = null;
      return;
    }
    if (round.status !== 'running' || !this.socket || pending.sentTo === this.socket) return;
    try {
      this.send({ type: 'host.result', roundId: pending.roundId, winners: pending.winners });
      // The server acknowledges with a terminal snapshot. An interrupted
      // connection retries only after the new socket authenticates this round.
      pending.sentTo = this.socket;
    } catch {
      this.socket.close(4000, 'result delivery failed');
    }
  }

  public cancelRound(roundId: string): void {
    try {
      this.send({ type: 'host.cancel', roundId });
    } catch {
      // The room will cancel a scheduled round after the host disconnects.
    }
  }

  public closeRoom(): void {
    try {
      this.send({ type: 'host.close' });
    } catch {
      // Closing the local socket still releases the host connection.
    }
  }

  public leave(): void {
    try {
      this.send({ type: 'leave' });
    } catch {
      // The local session is cleared below even if the socket is already gone.
    }
    removeSession(roomStorageKey(this.roomCode));
    this.participantId = null;
    this.resumeToken = null;
  }

  public getLocalStartTime(startAt: number): number {
    return startAt - this.serverClockOffsetMs;
  }

  public getEstimatedServerTime(): number {
    return Date.now() + this.serverClockOffsetMs;
  }

  public requestPhysicsTickSync(roundId: string): string | null {
    if (this.role !== 'guest') return null;
    const requestId = randomId('sync');
    try {
      this.send({ type: 'guest.sync-request', requestId, roundId });
      return requestId;
    } catch {
      return null;
    }
  }

  public respondToPhysicsTickSync(
    requestId: string,
    roundId: string,
    physicsTick: number,
    sampledAt: number,
    playback: SharedPlaybackState,
    playbackSequence: number
  ): boolean {
    if (this.role !== 'host') return false;
    try {
      this.send({
        type: 'host.sync-response',
        requestId,
        roundId,
        physicsTick,
        sampledAt,
        playback,
        playbackSequence,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Schedule against a performance.now deadline derived from the room clock. */
  public scheduleAt(startAt: number, callback: () => void): () => void {
    const target = performance.now() + (startAt - (Date.now() + this.serverClockOffsetMs));
    let timer: number | null = null;
    let frame: number | null = null;
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      const remaining = target - performance.now();
      if (remaining <= 0) {
        callback();
        return;
      }
      if (remaining > 32) {
        timer = window.setTimeout(tick, Math.min(remaining - 8, 250));
      } else if (typeof window.requestAnimationFrame === 'function') {
        frame = window.requestAnimationFrame(tick);
      } else {
        timer = window.setTimeout(tick, Math.max(1, remaining));
      }
    };
    tick();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }

  private sendHello(): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const message =
      this.role === 'host'
        ? {
            type: 'hello' as const,
            protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
            role: 'host' as const,
            hostToken: this.hostToken ?? '',
            broadcastSession: this.broadcastSession,
            supportsPhysicsTickCatchUp: true as const,
          }
        : {
            type: 'hello' as const,
            protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
            role: 'guest' as const,
            supportsPhysicsTickCatchUp: true as const,
            ...(this.participantId && this.resumeToken
              ? { participantId: this.participantId, resumeToken: this.resumeToken }
              : this.displayName
                ? { displayName: this.displayName, avatar: this.avatar }
                : {}),
          };
    this.send(message);
  }

  private send(message: object): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw new Error('Shared room is not connected');
    this.socket.send(JSON.stringify(message));
  }

  private handleMessage(data: unknown, resolve: () => void, reject: (error: Error) => void): void {
    let value: unknown = data;
    if (typeof data === 'string') {
      try {
        value = JSON.parse(data);
      } catch {
        return;
      }
    }
    const message = parseRoomServerMessage(value);
    if (!message || ('snapshot' in message && message.snapshot.roomCode !== this.roomCode)) return;
    switch (message.type) {
      case 'room.avatars': {
        if (!this.sawSnapshot || !this.watchingAvatars) return;
        const owner = this.socket;
        const nextPage = () => {
          if (!this.disposed && owner === this.socket && owner?.readyState === WebSocket.OPEN && this.sawSnapshot)
            this.send({ type: 'avatar.sync' });
        };
        this.emit(message.more ? { ...message, nextPage } : message);
        break;
      }
      case 'roster.update': {
        if (!this.sawSnapshot || !this.snapshot) return;
        const next = applyRosterUpdate(this.snapshot, message);
        if (!next) {
          // A missed update is recoverable. Reauthenticate for a full roster.
          this.socket?.close(4000, 'resync roster');
          return;
        }
        if (next === this.snapshot) return;
        this.snapshot = next;
        // QR members in an accepted delta are always new. Full snapshots
        // (refresh, resync, or a returning guest) must not replay joins.
        if (this.role === 'host') {
          for (const member of message.members) {
            if (!member.source) this.emit({ type: 'qr.join', displayName: member.displayName });
          }
        }
        // Keep the authoritative view current for Start, but rebuild the
        // pre-race physics world at most once per burst of QR admissions.
        if (this.rosterTimer === null) {
          this.rosterTimer = window.setTimeout(() => {
            this.rosterTimer = null;
            if (this.sawSnapshot && this.snapshot && !this.disposed)
              this.emit({ type: 'snapshot', snapshot: this.snapshot });
          }, 60);
        }
        break;
      }
      case 'snapshot':
      case 'joined': {
        // A concurrent broadcast can arrive before the guest's credentials.
        // Only the joined message completes a guest handshake.
        if (message.type === 'joined') {
          if (this.role !== 'guest') return;
          this.participantId = message.participantId;
          this.resumeToken = message.resumeToken;
          writeSession(
            roomStorageKey(this.roomCode),
            JSON.stringify({ participantId: this.participantId, resumeToken: this.resumeToken })
          );
        }
        const accepted = this.acceptSnapshot(message.snapshot);
        if (accepted) {
          this.cancelRosterTimer();
          if (this.role === 'host' && this.snapshot?.mode !== message.snapshot.mode) {
            // A dormant login belongs to this open tab only. Reloading a local
            // game should not restore an inaccessible background room.
            if (message.snapshot.mode === 'standby') {
              removeSession(HOST_ROOM_CODE_KEY);
              removeSession(`${HOST_TOKEN_PREFIX}${this.roomCode}`);
            } else if (this.snapshot?.mode === 'standby' && this.hostToken) {
              writeSession(`${HOST_TOKEN_PREFIX}${this.roomCode}`, this.hostToken);
              writeSession(HOST_ROOM_CODE_KEY, this.roomCode);
            }
          }
          this.snapshot = message.snapshot;
        }
        if (this.role === 'guest' && !this.sawSnapshot && message.type !== 'joined') return;
        const snapshot = this.snapshot;
        if (!snapshot) return;
        if (this.pendingPreparation && snapshot.preparation?.id === this.pendingPreparation.id)
          this.pendingPreparation.resolve(snapshot);
        this.updateOwnDisplayName(snapshot);
        const syncAvatars = this.watchingAvatars && !this.sawSnapshot;
        this.sawSnapshot = true;
        this.setStatus('connected');
        if (syncAvatars) this.send({ type: 'avatar.sync' });
        this.flushPendingResult();
        if (message.type === 'joined') this.emit({ type: 'joined', participantId: message.participantId, snapshot });
        else if (accepted) this.emit({ type: 'snapshot', snapshot });
        resolve();
        break;
      }
      case 'broadcast.activity':
      case 'broadcast.status':
      case 'broadcast.warning':
        if (this.role === 'host') this.emit(message);
        break;
      case 'round.scheduled':
        {
          const round = this.mergeRoundPlayback(message.round);
          if (this.acceptRound(round)) {
            if (this.snapshot) this.snapshot = { ...this.snapshot, scheduledRound: round };
            this.emit({ type: 'scheduled', requestId: message.requestId, round });
            this.pendingSchedules.get(message.requestId)?.resolve(round);
          } else {
            this.pendingSchedules.get(message.requestId)?.reject(new Error('The scheduled round is no longer active'));
          }
        }
        this.pendingSchedules.delete(message.requestId);
        break;
      case 'round.started':
        {
          const round = this.mergeRoundPlayback(message.round);
          if (!this.acceptRound(round)) return;
          if (this.snapshot) this.snapshot = { ...this.snapshot, scheduledRound: round };
          this.flushPendingResult();
          this.emit({ type: 'started', round });
        }
        break;
      case 'round.sync-request':
        this.emit({
          type: 'sync-request',
          requestId: message.requestId,
          roundId: message.roundId,
          participantId: message.participantId,
        });
        break;
      case 'round.catchup':
        this.emit({
          type: 'catchup',
          requestId: message.requestId,
          round: message.round,
          physicsTick: message.physicsTick,
          sampledAt: message.sampledAt,
          playback: message.playback,
          playbackSequence: message.playbackSequence,
        });
        break;
      case 'round.catchup-failed':
        this.emit({
          type: 'catchup-failed',
          requestId: message.requestId,
          roundId: message.roundId,
          reason: message.reason,
        });
        break;
      case 'round.playback-control':
        {
          const snapshot = this.snapshot;
          const current = snapshot?.scheduledRound;
          if (!snapshot || !current || current.roundId !== message.roundId) return;
          if (message.controlSequence <= current.playbackSequence) return;
          const round: ScheduledRound = {
            ...current,
            playback: message.playback,
            playbackEffectiveAt: message.effectiveAt,
            playbackSequence: message.controlSequence,
          };
          this.snapshot = { ...snapshot, scheduledRound: round };
          this.emit({
            type: 'playback-control',
            roundId: message.roundId,
            controlSequence: message.controlSequence,
            effectiveAt: message.effectiveAt,
            playback: message.playback,
          });
        }
        break;
      case 'round.result':
        if (!this.acceptSnapshot(message.snapshot)) return;
        this.snapshot = message.snapshot;
        this.flushPendingResult();
        this.emit({ type: 'result', result: message.result, snapshot: message.snapshot });
        break;
      case 'round.cancelled':
        if (!this.acceptSnapshot(message.snapshot)) return;
        this.snapshot = message.snapshot;
        this.flushPendingResult();
        this.emit({ type: 'cancelled', roundId: message.roundId, reason: message.reason, snapshot: message.snapshot });
        break;
      case 'room.closed':
        if (!this.acceptSnapshot(message.snapshot)) return;
        this.snapshot = message.snapshot;
        this.pendingResult = null;
        this.disposed = true;
        if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.emit({ type: 'closed', reason: message.reason, snapshot: message.snapshot });
        this.socket?.close(4002, 'room closed');
        break;
      case 'pong': {
        const receivedAt = Date.now();
        if (this.role === 'host' && message.streamIds) this.emit({ type: 'broadcast.sync', ids: message.streamIds });
        const roundTrip = Math.max(0, receivedAt - message.clientSentAt);
        const estimate = message.serverTime - (message.clientSentAt + roundTrip / 2);
        // Keep samples in arrival order and prefer the lowest latency, even
        // when the device clock really is far from the room clock.
        this.offsetSamples.push({ roundTrip, offset: estimate });
        if (this.offsetSamples.length > 5) this.offsetSamples.shift();
        this.serverClockOffsetMs = this.offsetSamples.reduce((best, next) =>
          next.roundTrip <= best.roundTrip ? next : best
        ).offset;
        break;
      }
      case 'error': {
        const reason = message.code === 'protocol_mismatch' ? ROOM_VERSION_ERROR : message.message;
        if (this.role === 'guest' && message.code === 'roster_cleared') {
          this.participantId = this.resumeToken = null;
          removeSession(roomStorageKey(this.roomCode));
        }
        this.emit({ type: 'error', code: message.code, message: reason });
        if (message.requestId) {
          if (this.pendingPreparation?.id === message.requestId) this.pendingPreparation.reject(new Error(reason));
          this.pendingSchedules.get(message.requestId)?.reject(new Error(reason));
          this.pendingSchedules.delete(message.requestId);
        }
        if (
          !this.sawSnapshot ||
          message.code === 'protocol_mismatch' ||
          (this.role === 'guest' && (message.code === 'sharing_disabled' || message.code === 'roster_cleared'))
        ) {
          this.disposed = true;
          reject(new Error(reason));
          this.socket?.close(4003, 'room authentication failed');
        }
        break;
      }
    }
  }

  private emit(event: SharedRoomClientEvent): void {
    this.dispatchEvent(new CustomEvent<SharedRoomClientEvent>('room', { detail: event }));
  }

  private acceptSnapshot(snapshot: RoomSnapshot): boolean {
    return snapshot.roomCode === this.roomCode && (!this.snapshot || snapshot.revision >= this.snapshot.revision);
  }

  private acceptRound(round: ScheduledRound): boolean {
    const current = this.snapshot?.scheduledRound;
    if (!current) return true;
    if (round.sequence < current.sequence) return false;
    if (round.sequence !== current.sequence || round.roundId !== current.roundId) return true;
    const statusRank: Record<ScheduledRound['status'], number> = {
      scheduled: 0,
      running: 1,
      finished: 2,
      cancelled: 2,
    };
    return statusRank[round.status] >= statusRank[current.status];
  }

  private mergeRoundPlayback(round: ScheduledRound): ScheduledRound {
    const current = this.snapshot?.scheduledRound;
    if (!current || current.roundId !== round.roundId || current.sequence !== round.sequence) return round;
    return current.playbackSequence > round.playbackSequence
      ? {
          ...round,
          playback: current.playback,
          playbackEffectiveAt: current.playbackEffectiveAt,
          playbackSequence: current.playbackSequence,
        }
      : round;
  }

  private updateOwnDisplayName(snapshot: RoomSnapshot): void {
    if (!this.participantId) return;
    this.displayName =
      snapshot.participants.find((participant) => participant.participantId === this.participantId)?.displayName ??
      this.displayName;
  }

  private setStatus(status: SharedRoomConnectionStatus): void {
    if (this.connectionStatus === status) return;
    this.connectionStatus = status;
    this.emit({ type: 'connection', status });
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => this.scheduleReconnect());
    }, 1000);
  }

  private startClockSync(): void {
    this.stopClockSync();
    const ping = () => {
      if (this.socket?.readyState === WebSocket.OPEN) {
        const clientSentAt = Date.now();
        try {
          this.send({ type: 'ping', id: randomId('ping'), clientSentAt });
        } catch {
          // The close handler owns reconnect scheduling.
        }
      }
    };
    ping();
    this.pingTimer = window.setInterval(ping, 15_000);
  }

  private cancelRosterTimer(): void {
    if (this.rosterTimer !== null) window.clearTimeout(this.rosterTimer);
    this.rosterTimer = null;
  }

  private stopClockSync(): void {
    this.cancelRosterTimer();
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.pingTimer = null;
  }
}

export type { RoomParticipant };
