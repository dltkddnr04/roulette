import type { StreamControl, StreamNotice } from './broadcast/control';
import type { Platform } from './broadcast/platforms';
import { dispatchRoomMessage } from './room/client/messages';
import { createRoomClientState, type MessageContext } from './room/client/state';
import { forgetGuest, forgetHost, getStoredGuestSession, readHost, rememberHost } from './room/client/storage';
import { isValidRoomCode, isValidToken } from './room/protocol/identity';
import {
  hasRoomSource,
  normalizeRoomDisplayName,
  parseRoomServerMessage,
  type ReplayDescriptor,
  ROOM_VERSION_ERROR,
  type RoomClientMessage,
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

const ROOM_REQUEST_TIMEOUT_MS = 15_000;
function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let value = '';
  for (const byte of bytes) value += byte.toString(16).padStart(2, '0');
  return `${prefix}-${value}`;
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

export class SharedRoomClient extends EventTarget {
  public readonly roomCode: string;
  public readonly role: SharedRoomRole;
  private readonly hostToken: string | null;
  private readonly state = createRoomClientState();
  private readonly messageContext: MessageContext;
  private avatar?: string;
  private winnerAvatar?: string;
  private connectionStatus: SharedRoomConnectionStatus = 'idle';
  private connectPromise: Promise<void> | null = null;
  private connectReject: ((error: Error) => void) | null = null;
  // Fresh on reload or host replacement. Only this tab may resume its streams.
  private readonly broadcastSession: string | undefined;
  private pingTimer: number | null = null;

  private constructor(roomCode: string, role: SharedRoomRole, hostToken: string | null, displayName: string | null) {
    super();
    this.roomCode = roomCode;
    this.role = role;
    this.messageContext = {
      state: this.state,
      role,
      roomCode,
      hostToken,
      emit: (event) => this.emit(event),
      send: (message) => this.send(message),
      setConnected: () => this.setStatus('connected'),
      flushPendingResult: () => this.flushPendingResult(),
      cancelRosterTimer: () => this.cancelRosterTimer(),
    };
    this.hostToken = hostToken;
    this.broadcastSession = role === 'host' ? crypto.randomUUID().replace(/-/g, '') : undefined;
    const stored = role === 'guest' ? getStoredGuestSession(roomCode) : null;
    this.state.participantId = stored?.participantId ?? null;
    this.state.resumeToken = stored?.resumeToken ?? null;
    this.state.displayName = displayName;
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
    if (!response.ok || !body || !isValidRoomCode(body.roomCode) || !isValidToken(body.hostToken)) {
      throw new Error('Shared room could not be created');
    }
    rememberHost(body.roomCode, body.hostToken);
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
    const host = readHost();
    return host ? new SharedRoomClient(host.roomCode, 'host', host.token, null) : null;
  }

  public get status(): SharedRoomConnectionStatus {
    return this.connectionStatus;
  }

  public get currentSnapshot(): RoomSnapshot | null {
    return this.state.snapshot;
  }

  public get currentParticipantId(): string | null {
    return this.state.participantId;
  }

  public get currentDisplayName(): string | null {
    return this.state.displayName;
  }

  public setGuestDisplayName(value: string): void {
    this.state.displayName = normalizeRoomDisplayName(value);
  }

  public async connect(): Promise<void> {
    if (this.state.disposed) throw new Error('Shared room client is closed');
    if (this.connectPromise) return this.connectPromise;
    if (this.state.socket?.readyState === WebSocket.OPEN) return;
    if (this.state.reconnectTimer !== null) window.clearTimeout(this.state.reconnectTimer);
    this.state.reconnectTimer = null;
    let timeout: number | undefined;
    const connection = new Promise<void>((resolve, reject) => {
      this.connectReject = reject;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(
        `${protocol}//${window.location.host}/api/rooms/${encodeURIComponent(this.roomCode)}/ws`
      );
      this.state.socket = socket;
      this.state.sawSnapshot = false;

      timeout = window.setTimeout(() => {
        if (this.state.socket !== socket || this.state.sawSnapshot) return;
        reject(new Error('Shared room connection timed out'));
        socket.close(4000, 'connection timeout');
      }, ROOM_REQUEST_TIMEOUT_MS);
      socket.addEventListener('open', () => {
        if (this.state.socket !== socket) return;
        try {
          this.sendHello();
          this.startClockSync();
        } catch (error) {
          reject(error);
          socket.close(4000, 'connection failed');
        }
      });
      socket.addEventListener('message', (event) => {
        if (this.state.socket !== socket) return;
        if (!this.state.disposed) this.handleMessage(event.data, resolve, reject);
      });
      socket.addEventListener('error', () => {
        if (this.state.socket !== socket) return;
        if (!this.state.sawSnapshot) reject(new Error('Shared room connection failed'));
        this.setStatus('error');
      });
      socket.addEventListener('close', (event) => {
        // Events from a superseded socket must not affect the current one.
        if (this.state.socket !== socket) return;
        this.stopClockSync();
        this.state.socket = null;
        this.connectReject = null;
        reject(new Error('Shared room connection closed'));
        this.rejectPendingSchedules(new Error('Shared room disconnected'));
        this.state.sawSnapshot = false;
        if (event.code === 4001) {
          this.state.disposed = true;
          this.setStatus('closed');
          this.emit({ type: 'error', code: 'connection_replaced', message: 'This room session was opened elsewhere' });
          return;
        }
        if (this.state.disposed) {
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
    // Publish only after a synchronous listener can safely cancel or join
    // this exact attempt. The status event may re-enter connect/disconnect.
    this.setStatus(this.state.snapshot ? 'reconnecting' : 'connecting');
    return promise;
  }

  public disconnect(): void {
    if (this.role === 'host') forgetHost(this.roomCode, this.hostToken);
    this.dispose();
  }

  /** Release this view's transport. A reload can still authenticate using
   * session storage. Only an explicit disconnect forgets the host. */
  public dispose(): void {
    this.state.disposed = true;
    if (this.state.reconnectTimer !== null) window.clearTimeout(this.state.reconnectTimer);
    this.state.reconnectTimer = null;
    this.stopClockSync();
    this.state.pendingResult = null;
    this.connectReject?.(new Error('Shared room disconnected'));
    this.connectReject = null;
    const socket = this.state.socket;
    this.state.socket = null;
    socket?.close();
    this.rejectPendingSchedules(new Error('Shared room disconnected'));
    this.setStatus('closed');
  }

  public async join(displayName: string, avatar?: string, winnerAvatar?: string): Promise<void> {
    const normalized = normalizeRoomDisplayName(displayName);
    if (!normalized) throw new Error('Enter a valid participant name');
    this.state.displayName = normalized;
    this.avatar = avatar;
    this.winnerAvatar = avatar ? winnerAvatar : undefined;
    try {
      await this.connect();
    } finally {
      this.avatar = undefined;
      this.winnerAvatar = undefined;
    }
  }

  public async prepareRoster(): Promise<RoomSnapshot> {
    if (this.role !== 'host' || this.status !== 'connected' || this.state.pendingPreparation)
      throw new Error('The shared round could not be prepared');
    const id = randomId('prepare');
    const timer = window.setTimeout(() => {
      if (this.state.pendingPreparation?.id === id)
        this.state.pendingPreparation.reject(new Error('The shared round could not be prepared'));
    }, ROOM_REQUEST_TIMEOUT_MS);
    try {
      return await new Promise<RoomSnapshot>((resolve, reject) => {
        this.state.pendingPreparation = { id, resolve, reject };
        this.send({ type: 'host.prepare', requestId: id });
      });
    } catch (error) {
      this.releaseRoster(id);
      throw error;
    } finally {
      window.clearTimeout(timer);
      this.state.pendingPreparation = null;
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
    if (this.status !== 'connected') await this.connect();
    const requestId = randomId('schedule');
    const timeout = window.setTimeout(() => {
      const request = this.state.pendingSchedules.get(requestId);
      if (!request) return;
      this.state.pendingSchedules.delete(requestId);
      request.reject(new Error('Shared round scheduling timed out'));
      // Reauthenticate to reconcile a schedule whose acknowledgement was lost.
      this.state.socket?.close(4000, 'schedule timeout');
    }, ROOM_REQUEST_TIMEOUT_MS);
    const promise = new Promise<ScheduledRound>((resolve, reject) => {
      this.state.pendingSchedules.set(requestId, { resolve, reject });
    });
    try {
      this.send({ type: 'host.schedule', requestId, replay, playback, preparationId });
    } catch (error) {
      const pending = this.state.pendingSchedules.get(requestId);
      this.state.pendingSchedules.delete(requestId);
      pending?.reject(error instanceof Error ? error : new Error('Shared room is not connected'));
    }
    return promise.finally(() => window.clearTimeout(timeout));
  }

  private rejectPendingSchedules(error: Error): void {
    this.state.pendingPreparation?.reject(error);
    this.state.pendingPreparation = null;
    for (const pending of this.state.pendingSchedules.values()) pending.reject(error);
    this.state.pendingSchedules.clear();
  }

  // Only game views subscribe. The short-lived join form needs no photos.
  public watchAvatars(): void {
    if (this.state.watchingAvatars) return;
    this.state.watchingAvatars = true;
    if (this.state.sawSnapshot && this.status === 'connected') this.send({ type: 'avatar.sync' });
  }

  public changeRoster(action: RoomRosterAction, expectedRevision?: number): void {
    if (this.role !== 'host' || this.status !== 'connected') return;
    this.send({ type: 'host.roster', action, expectedRevision });
    if (action === 'pause' || action === 'next') writeLocalStorage(ROUND_ENTRY_PREFERENCE, action);
    if (action === 'open-qr' || action === 'close-qr') writeLocalStorage(QR_ENTRY_PREFERENCE, action);
  }

  public controlStream(message: StreamControl): boolean {
    if (
      this.state.disposed ||
      this.role !== 'host' ||
      this.status !== 'connected' ||
      (message.action !== 'stop' && !hasRoomSource(this.state.snapshot?.mode, 'broadcast'))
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
    action: 'authorize' | 'remember' | 'restore' | 'photo',
    data: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Response> {
    if (
      this.state.disposed ||
      !this.hostToken ||
      !this.broadcastSession ||
      this.status !== 'connected' ||
      !hasRoomSource(this.state.snapshot?.mode, 'broadcast')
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
    if (this.role !== 'host' || this.state.disposed || this.state.pendingResult?.roundId === roundId) return;
    this.state.pendingResult = { roundId, winners: [...winners], sentTo: null };
    this.flushPendingResult();
  }

  private flushPendingResult(): void {
    const pending = this.state.pendingResult;
    if (!pending || !this.state.sawSnapshot || !this.state.snapshot) return;
    const round = this.state.snapshot.scheduledRound;
    if (
      this.state.snapshot.status !== 'open' ||
      round?.roundId !== pending.roundId ||
      round.status === 'cancelled' ||
      round.status === 'finished'
    ) {
      this.state.pendingResult = null;
      return;
    }
    if (round.status !== 'running' || !this.state.socket || pending.sentTo === this.state.socket) return;
    try {
      this.send({ type: 'host.result', roundId: pending.roundId, winners: pending.winners });
      // The server acknowledges with a terminal snapshot. An interrupted
      // connection retries only after the new socket authenticates this round.
      pending.sentTo = this.state.socket;
    } catch {
      this.state.socket.close(4000, 'result delivery failed');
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
    forgetGuest(this.roomCode);
    this.state.participantId = null;
    this.state.resumeToken = null;
  }

  public getLocalStartTime(startAt: number): number {
    return startAt - this.state.serverClockOffsetMs;
  }

  public getEstimatedServerTime(): number {
    return Date.now() + this.state.serverClockOffsetMs;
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
    const target = performance.now() + (startAt - (Date.now() + this.state.serverClockOffsetMs));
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
    if (!this.state.socket || this.state.socket.readyState !== WebSocket.OPEN) return;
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
            ...(this.state.participantId && this.state.resumeToken
              ? { participantId: this.state.participantId, resumeToken: this.state.resumeToken }
              : this.state.displayName
                ? { displayName: this.state.displayName, avatar: this.avatar, winnerAvatar: this.winnerAvatar }
                : {}),
          };
    this.send(message);
  }

  private send(message: RoomClientMessage): void {
    if (!this.state.socket || this.state.socket.readyState !== WebSocket.OPEN)
      throw new Error('Shared room is not connected');
    this.state.socket.send(JSON.stringify(message));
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
    if (message) dispatchRoomMessage(this.messageContext, message, resolve, reject);
  }

  private emit(event: SharedRoomClientEvent): void {
    this.dispatchEvent(new CustomEvent<SharedRoomClientEvent>('room', { detail: event }));
  }

  private setStatus(status: SharedRoomConnectionStatus): void {
    if (this.connectionStatus === status) return;
    this.connectionStatus = status;
    this.emit({ type: 'connection', status });
  }

  private scheduleReconnect(): void {
    if (this.state.disposed || this.state.reconnectTimer !== null) return;
    this.state.reconnectTimer = window.setTimeout(() => {
      this.state.reconnectTimer = null;
      void this.connect().catch(() => this.scheduleReconnect());
    }, 1000);
  }

  private startClockSync(): void {
    this.stopClockSync();
    const ping = () => {
      if (this.state.socket?.readyState === WebSocket.OPEN) {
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
    if (this.state.rosterTimer !== null) window.clearTimeout(this.state.rosterTimer);
    this.state.rosterTimer = null;
  }

  private stopClockSync(): void {
    this.cancelRosterTimer();
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.pingTimer = null;
  }
}

export type { RoomParticipant };

export { getStoredGuestSession } from './room/client/storage';
