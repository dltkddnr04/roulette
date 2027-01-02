import type { DurableObjectStorage } from '@cloudflare/workers-types';
import type { BroadcastBindings } from './broadcast/server/authorization';
import { admitEntries, type StoredMember } from './broadcast/server/enrollment';
import type { BroadcastEntry, EntryAward, EntryTarget } from './broadcast/server/entries';
import { RoomStreams } from './broadcast/server/room';
import { allowedOrigin } from './broadcast/server/routes';
import { TransientGrants } from './broadcast/server/transient';
import { isBoundedString, isFiniteNumber } from './room/protocol/guards';
import { type Admission, admitConnection, resolveCredentials } from './room/server/admission';
import { type AlarmStorage, RoomAlarms, refreshRoomExpiry } from './room/server/alarms';
import { avatarPage } from './room/server/avatarPage';
import { decodeClientFrame } from './room/server/frame';
import { type RoomConnections, RoomPeers, type RoomWebSocket, type SocketAttachment } from './room/server/peers';
import { cloneResult, cloneRound, roomSnapshot, rosterUpdate } from './room/server/publicState';
import { applyRosterCommand, needsEntryBoundary, type RosterCommand, type RosterEffect } from './room/server/roster';
import { advanceScheduledRound, applyRoundCommand, type RoundChange, type RoundCommand } from './room/server/rounds';
import type { PersistedRoomState, PersistedSyncRequest } from './room/server/stateCodec';
import { type AvatarChange, type RoomDatabase, RoomStorage } from './room/server/storage';
import { checkSyncSample, enqueueSync, takeSyncRequests } from './room/server/sync';
import { equalSecrets, generateToken, hashSecret } from './server/credentials';
import { jsonError, readJsonBody, reply } from './server/http';
import {
  entriesPaused,
  hasRoomSource,
  isRoomMode,
  isValidRoomCode,
  type RoomClientMessage,
  SHARED_ROOM_MAX_TOKEN_LENGTH,
  SHARED_ROOM_PROTOCOL_VERSION,
  SHARED_ROOM_SYNC_FAILURE_REASONS,
  SHARED_ROOM_TTL_MS,
  type SharedRoomSyncFailureReason,
} from './sharedRoomProtocol';

const HOST_DISCONNECT_GRACE_MS = 2500;
const BROADCAST_WATCHDOG_MS = 75_000;
const BROADCAST_STOP_MS = 5 * 60_000;
// A background Safari tab can go silent for longer than five minutes while
// its room WebSocket remains open. Give explicit hidden reports a longer lease.
const HIDDEN_LEASE_MS = 60 * 60_000;
const MAX_INTERNAL_CREATE_BODY_BYTES = 16 * 1024;
interface DurableObjectStateLike extends RoomConnections {
  storage: AlarmStorage & RoomDatabase;
}

export class RoomDurableObject {
  private readonly storage: RoomStorage;
  private readonly peers: RoomPeers;
  private readonly alarms: RoomAlarms;
  private readonly grants: TransientGrants;
  private readonly grantStorageAvailable: boolean;
  private expiration?: Promise<void>;

  private streams?: RoomStreams;
  private admission: EntryTarget['currentSnapshot'] = null;
  private profileTargets?: { expiresAt: number; viewers: Map<string, StoredMember> };

  constructor(
    state: DurableObjectStateLike,
    private readonly env: BroadcastBindings = {}
  ) {
    this.storage = new RoomStorage(state.storage);
    this.peers = new RoomPeers(state);
    this.grants = new TransientGrants(state.storage as unknown as DurableObjectStorage);
    this.grantStorageAvailable = 'transaction' in state.storage && 'list' in state.storage;
    this.alarms = new RoomAlarms(state.storage, (room) => this.broadcastDeadline(room));
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/internal/create') return await this.handleCreate(request);
      const streamPath = /^\/internal\/broadcast\/([a-z]+)\/(authorize|callback|remember|restore)$/.exec(url.pathname);
      if (streamPath && request.method === 'POST') {
        if (!allowedOrigin(url, this.env)) return reply(403);
        const [, source, action] = streamPath;
        const data = await readJsonBody(request, MAX_INTERNAL_CREATE_BODY_BYTES);
        if (!data) return reply(400);
        const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{1,256})$/)?.[1];
        const digest = action !== 'callback' && token ? await hashSecret(token) : null;
        const state = this.storage.read();
        const tab = this.peers.hostTab();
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
    this.alarms.fired();
    if (this.grantStorageAvailable) await this.grants.purgeExpired();
    const state = this.storage.read();
    if (!state) return;

    const now = Date.now();
    if (now >= state.expiresAt) {
      await this.expireRoom(state);
      return;
    }

    this.checkBroadcastWatchdog(state, now);
    if (state.preparation && now >= state.preparation.expiresAt) this.releasePreparation(state);
    const overdueSyncRequests = state.pendingSyncRequests.filter((pending) => now >= pending.expiresAt);
    if (overdueSyncRequests.length > 0) {
      state.pendingSyncRequests = state.pendingSyncRequests.filter((pending) => now < pending.expiresAt);
      this.writeState(state);
      for (const pending of overdueSyncRequests) this.failSyncRequest(pending, 'timeout');
    }

    const graceDue = state.hostDisconnectCheckAt !== undefined && now >= state.hostDisconnectCheckAt;
    const round = state.scheduledRound;
    if (round?.status === 'scheduled' && (now >= round.startAt || graceDue)) {
      const change = advanceScheduledRound(state, now, this.peers.isHostConnected());
      if (change) return this.commitRound(state, change, now);
    }
    if (graceDue) {
      state.hostDisconnectCheckAt = undefined;
      this.writeState(state);
    }
    await this.alarms.schedule(state);
  }

  async webSocketMessage(webSocket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const socket = webSocket as RoomWebSocket;
    const parsed = decodeClientFrame(message);
    if (parsed.type === 'error') return this.peers.send(socket, parsed);
    try {
      await this.handleMessage(socket, parsed);
    } catch {
      this.peers.sendError(socket, 'room_unavailable', 'The room service could not process the message');
    }
  }

  async webSocketClose(webSocket: WebSocket, code = 1000): Promise<void> {
    const socket = webSocket as RoomWebSocket;
    const attachment = this.peers.getAttachment(socket);
    if (
      attachment.authenticated &&
      attachment.role === 'host' &&
      attachment.broadcastSession &&
      attachment.privateStreams &&
      !this.streams
    ) {
      const state = this.storage.read();
      if (state) this.streamsFor(attachment.broadcastSession, state);
    }
    // Complete the close handshake even when the peer initiated it. The
    // disconnect of a replaced host must not invalidate its successor's work.
    this.peers.setAttachment(socket, { role: 'unknown', authenticated: false });
    this.peers.safeClose(socket, code >= 3000 && code <= 4999 ? code : 1000, '');
    if (!attachment.authenticated || attachment.role !== 'host' || this.peers.isHostConnected()) return;
    this.streams?.disconnected(() => this.disposeStreams());

    const state = this.storage.read();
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
    await this.alarms.schedule(state);
  }

  async webSocketError(webSocket: WebSocket): Promise<void> {
    await this.webSocketClose(webSocket);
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

  private writeState(state: PersistedRoomState, change?: AvatarChange): void {
    this.storage.write(state, change);
    if (this.streams) this.updateAdmission(state);
  }

  private async handleCreate(request: Request): Promise<Response> {
    if (request.method !== 'POST') return jsonError('method_not_allowed', 'Room creation requires POST', 405);
    const body = await readJsonBody(request, MAX_INTERNAL_CREATE_BODY_BYTES);
    if (!body || !isBoundedString(body.hostToken, SHARED_ROOM_MAX_TOKEN_LENGTH)) {
      return jsonError('invalid_request', 'Room creation payload is invalid', 400);
    }
    const mode = body.mode === undefined ? 'sharing' : body.mode;
    if (!isValidRoomCode(body.roomCode) || !isFiniteNumber(body.expiresAt) || !isRoomMode(mode) || mode === 'standby') {
      return jsonError('invalid_request', 'Room creation payload is invalid', 400);
    }

    const hostTokenHash = await hashSecret(body.hostToken);
    const existing = this.storage.read();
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
    this.writeState(state, { type: 'reset', broadcastOnly: false });
    await this.alarms.schedule(state);
    return reply(200, {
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

    const state = this.storage.read();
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
    this.peers.accept(serverSocket);
    return new Response(null, {
      status: 101,
      webSocket: clientSocket,
    } as ResponseInit & { webSocket: RoomWebSocket });
  }

  private async handleMessage(socket: RoomWebSocket, message: RoomClientMessage): Promise<void> {
    if (message.type === 'hello') return this.handleHello(socket, message);
    const attachment = this.peers.getAttachment(socket);
    switch (message.type) {
      case 'ping':
        return this.handlePing(socket, message, attachment);
      case 'avatar.sync':
        return this.syncAvatars(socket, attachment);
      case 'leave':
        return this.handleLeave(socket, attachment);
      case 'guest.sync-request':
        return this.handleGuestSyncRequest(socket, attachment, message);
    }

    const requestId = 'requestId' in message ? message.requestId : undefined;
    if (!this.peers.requireHost(socket, attachment, requestId)) return;
    if (attachment.broadcastSession && attachment.privateStreams && !this.streams) {
      const state = this.storage.read();
      if (state) this.streamsFor(attachment.broadcastSession, state);
    }
    switch (message.type) {
      case 'host.broadcast':
        return this.handleBroadcast(socket, attachment, message);
      case 'host.sync-response':
        return this.handleHostSyncResponse(socket, attachment, message);
      case 'host.roster':
      case 'host.prepare':
      case 'host.release':
        return this.handleRoster(socket, message);
      case 'host.close':
        return this.handleClose(socket);
      default:
        return this.handleRound(socket, message);
    }
  }

  private handlePing(
    socket: RoomWebSocket,
    message: Extract<RoomClientMessage, { type: 'ping' }>,
    owner: SocketAttachment
  ): void {
    // A hibernating room socket can outlive in-memory OAuth sessions.
    // Reconcile only the owner's link handles on the existing clock ping.
    const includeLinks = owner.authenticated && owner.role === 'host' && owner.broadcastSession;
    if (includeLinks && owner.privateStreams) {
      const hidden = owner.broadcastWatchdog === 'hidden';
      const recovering = (!hidden && owner.broadcastWatchdog !== undefined) || owner.lastBroadcastPingAt === undefined;
      this.peers.setAttachment(socket, {
        ...owner,
        lastBroadcastPingAt: Date.now(),
        broadcastWatchdog: hidden ? 'hidden' : undefined,
      });
      if (recovering) {
        const state = this.storage.read();
        if (state) void this.alarms.schedule(state).catch(() => {});
      }
    }
    if (includeLinks && owner.privateStreams && !this.streams) {
      const state = this.storage.read();
      if (state) this.streamsFor(includeLinks, state);
    }
    this.peers.send(socket, {
      type: 'pong',
      id: message.id,
      clientSentAt: message.clientSentAt,
      serverTime: Date.now(),
      ...(includeLinks && {
        streamIds: this.streams?.activeIds() ?? [],
        auxiliaryIds: this.streams?.auxiliaryIds() ?? [],
      }),
    });
  }

  private broadcastDeadline(state: PersistedRoomState): number | undefined {
    if (state.status !== 'open' || !hasRoomSource(state.mode, 'broadcast')) return undefined;
    let deadline: number | undefined;
    for (const socket of this.peers.liveSockets()) {
      const a = this.peers.getAttachment(socket);
      if (
        !a.authenticated ||
        a.role !== 'host' ||
        !a.privateStreams ||
        !a.lastBroadcastPingAt ||
        a.broadcastWatchdog === 'stopped'
      )
        continue;
      const at =
        a.lastBroadcastPingAt +
        (a.broadcastWatchdog === 'hidden'
          ? HIDDEN_LEASE_MS
          : a.broadcastWatchdog === 'running'
            ? BROADCAST_STOP_MS
            : BROADCAST_WATCHDOG_MS);
      deadline = deadline === undefined ? at : Math.min(deadline, at);
    }
    return deadline;
  }

  private checkBroadcastWatchdog(state: PersistedRoomState, now: number): void {
    if (state.status !== 'open' || !hasRoomSource(state.mode, 'broadcast')) return;
    for (const socket of this.peers.liveSockets()) {
      const a = this.peers.getAttachment(socket);
      if (
        !a.authenticated ||
        a.role !== 'host' ||
        !a.broadcastSession ||
        !a.privateStreams ||
        a.broadcastWatchdog === 'stopped'
      )
        continue;
      const lastPing = a.lastBroadcastPingAt ?? now;
      if (a.lastBroadcastPingAt === undefined) {
        this.peers.setAttachment(socket, { ...a, lastBroadcastPingAt: lastPing });
        continue;
      }
      const elapsed = now - lastPing;
      if (elapsed < BROADCAST_WATCHDOG_MS || (a.broadcastWatchdog === 'hidden' && elapsed < HIDDEN_LEASE_MS)) continue;
      const running = elapsed < BROADCAST_STOP_MS;
      if (running && a.broadcastWatchdog === 'running') continue;
      if (!this.peers.setAttachment(socket, { ...a, broadcastWatchdog: running ? 'running' : 'stopped' })) continue;
      this.streamsFor(a.broadcastSession, state).watchdog(running);
    }
  }

  private handleBroadcast(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.broadcast' }>
  ): void {
    if (!attachment.broadcastSession) return;
    const state = this.storage.read();
    if (!state || state.status !== 'open' || state.expiresAt <= Date.now()) {
      this.peers.sendError(socket, 'room_closed', 'Room is closed');
      return;
    }
    if (!hasRoomSource(state.mode, 'broadcast')) {
      if (message.action === 'stop' && this.streams?.tab === attachment.broadcastSession) {
        this.streams.control(message);
        return;
      }
      this.peers.sendError(socket, 'broadcast_disabled', 'Broadcast mode is off.');
      return;
    }
    this.streamsFor(attachment.broadcastSession, state).control(message);
  }

  private async handleGuestSyncRequest(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'guest.sync-request' }>
  ): Promise<void> {
    if (!attachment.authenticated || attachment.role !== 'guest' || !attachment.participantId) {
      this.peers.sendError(socket, 'not_authenticated', 'Guest authentication is required', message.requestId);
      return;
    }
    if (!attachment.supportsPhysicsTickCatchUp) {
      this.peers.sendError(socket, 'unsupported_capability', 'Physics tick catch-up is not enabled', message.requestId);
      return;
    }

    const state = this.storage.read();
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

    const hostSocket = this.peers.findCatchUpCapableHost();
    if (!hostSocket) {
      this.sendCatchupFailed(socket, message.requestId, message.roundId, 'host_unavailable');
      return;
    }

    const decision = enqueueSync(state.pendingSyncRequests, attachment.participantId, message, now);
    if (decision === 'duplicate') return;
    if (decision !== 'accepted') {
      this.sendCatchupFailed(socket, message.requestId, message.roundId, decision);
      return;
    }
    this.writeState(state);
    this.peers.send(hostSocket, {
      type: 'round.sync-request',
      requestId: message.requestId,
      roundId: message.roundId,
      participantId: attachment.participantId,
    });
    await this.alarms.schedule(state);
  }

  private async handleHostSyncResponse(
    socket: RoomWebSocket,
    attachment: SocketAttachment,
    message: Extract<RoomClientMessage, { type: 'host.sync-response' }>
  ): Promise<void> {
    if (!attachment.supportsPhysicsTickCatchUp || !this.peers.liveSockets().includes(socket)) {
      this.peers.sendError(socket, 'unsupported_capability', 'Physics tick catch-up is not enabled', message.requestId);
      return;
    }

    const state = this.storage.read();
    if (!state) return;
    const pendingIndex = state.pendingSyncRequests.findIndex((pending) => pending.requestId === message.requestId);
    if (pendingIndex < 0) return;
    const pending = state.pendingSyncRequests[pendingIndex];
    const now = Date.now();

    if (now >= state.expiresAt) {
      await this.expireRoom(state);
      return;
    }

    const outcome = checkSyncSample(state, pending, message, now);
    const guestSocket = outcome.type === 'deliver' ? this.peers.findGuestSocket(pending.participantId) : undefined;
    if (outcome.type === 'deliver' && !guestSocket) return;

    state.pendingSyncRequests.splice(pendingIndex, 1);
    this.writeState(state);
    if (outcome.type === 'failed') this.failSyncRequest(pending, outcome.reason);
    if (outcome.type === 'deliver' && guestSocket) {
      this.peers.send(guestSocket, {
        type: 'round.catchup',
        requestId: pending.requestId,
        round: cloneRound(outcome.round),
        physicsTick: message.physicsTick,
        sampledAt: message.sampledAt,
        playback: { ...message.playback },
        playbackSequence: message.playbackSequence,
      });
    }
    await this.alarms.schedule(state);
  }

  private async handleHello(
    socket: RoomWebSocket,
    message: Extract<RoomClientMessage, { type: 'hello' }>
  ): Promise<void> {
    const currentAttachment = this.peers.getAttachment(socket);
    if (currentAttachment.authenticated) {
      this.peers.sendError(socket, 'already_authenticated', 'Connection is already authenticated');
      return;
    }

    const identity = await resolveCredentials(message);
    if (!this.peers.liveSockets().includes(socket)) return;
    if (this.peers.getAttachment(socket).authenticated) {
      this.peers.sendError(socket, 'already_authenticated', 'Connection is already authenticated');
      return;
    }
    let state = this.storage.read();
    if (!state) {
      this.peers.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    if (Date.now() >= state.expiresAt) {
      await this.expireRoom(state);
      this.peers.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }

    // A late alarm must be reflected in the joining guest's snapshot.
    if (
      message.role === 'guest' &&
      state.scheduledRound?.status === 'scheduled' &&
      Date.now() >= state.scheduledRound.startAt
    ) {
      const now = Date.now();
      const change = advanceScheduledRound(state, now, this.peers.isHostConnected());
      if (change) await this.commitRound(state, change, now);
      state = this.storage.read();
      if (!state || !this.peers.liveSockets().includes(socket)) return;
      if (this.peers.getAttachment(socket).authenticated) {
        this.peers.sendError(socket, 'already_authenticated', 'Connection is already authenticated');
        return;
      }
      if (Date.now() >= state.expiresAt) {
        await this.expireRoom(state);
        this.peers.sendError(socket, 'room_expired', 'Room has expired');
        return;
      }
    }
    const admission = admitConnection(state, identity, Date.now());
    if (admission.type === 'error') {
      this.peers.sendError(socket, admission.code, admission.message);
      return;
    }
    if (!this.commitAdmission(socket, message, state, admission)) return;
    if (admission.type === 'host') {
      if (this.streams?.tab !== message.broadcastSession) this.disposeStreams();
      this.streams?.connected();
      this.peers.replaceOlder(socket);
      const frame = { type: 'snapshot' as const, snapshot: roomSnapshot(state) };
      if (admission.released) this.peers.broadcast(frame);
      else this.peers.send(socket, frame);
      for (const request of admission.failed) this.failSyncRequest(request, 'host_unavailable');
    } else {
      const { participant, resumeToken, resumed } = admission;
      const { participantId } = participant;
      if (resumed) this.peers.replaceOlder(socket, participantId);
      this.peers.send(socket, { type: 'joined', participantId, resumeToken, snapshot: roomSnapshot(state) });
      if (!resumed) {
        this.peers.broadcast(rosterUpdate(state, [participant]), socket);
        if (message.avatar)
          this.peers.broadcast({ type: 'room.avatars', images: [{ participantId, image: message.avatar }] });
      }
    }
    if (admission.save) await this.alarms.schedule(state);
  }

  /** Both serialization and SQLite can fail. Do not close anyone's previous
   * transport or publish a new identity until both local steps succeed. */
  private commitAdmission(
    socket: RoomWebSocket,
    message: Extract<RoomClientMessage, { type: 'hello' }>,
    state: PersistedRoomState,
    admission: Exclude<Admission, { type: 'error' }>
  ): boolean {
    if (
      !this.peers.setAttachment(socket, {
        role: admission.type,
        authenticated: true,
        ...(admission.type === 'guest' && { participantId: admission.participant.participantId }),
        ...(message.broadcastSession && { broadcastSession: message.broadcastSession }),
        ...(message.supportsPhysicsTickCatchUp && { supportsPhysicsTickCatchUp: true }),
      })
    )
      return false;
    try {
      if (admission.save) {
        const avatar: AvatarChange | undefined =
          admission.type === 'guest' && !admission.resumed && message.avatar
            ? {
                type: 'store',
                order: admission.participant.order,
                participantId: admission.participant.participantId,
                image: message.avatar,
              }
            : undefined;
        this.writeState(state, avatar);
      }
      return true;
    } catch (error) {
      this.peers.setAttachment(socket, { role: 'unknown', authenticated: false });
      throw error;
    }
  }

  private storeAvatar(member: StoredMember, image: string): void {
    const { participantId, order } = member;
    this.storage.storeAvatar(order, participantId, image, !!member.source);
    this.peers.broadcast({ type: 'room.avatars', images: [{ participantId, image }] });
  }

  private syncAvatars(socket: RoomWebSocket, attachment: SocketAttachment): void {
    // The cursor belongs to the authenticated socket, not the request. A
    // subscriber cannot repeatedly request the same large initial page.
    if (!attachment.authenticated || attachment.avatarCursor === -1) return;
    const room = this.storage.read();
    if (!room || room.status !== 'open' || room.expiresAt <= Date.now()) return;
    if (
      attachment.role === 'guest' &&
      (!hasRoomSource(room.mode, 'sharing') ||
        !room.participants.some((member) => member.participantId === attachment.participantId))
    )
      return;
    const { images, more, cursor } = avatarPage(this.storage, room.participants, attachment.avatarCursor ?? -1);
    if (!this.peers.setAttachment(socket, { ...attachment, avatarCursor: more ? cursor : -1 })) return;
    if (images.length) this.peers.send(socket, { type: 'room.avatars', images, ...(more && { more: true as const }) });
  }

  private releasePreparation(state: PersistedRoomState): void {
    state.preparation = undefined;
    this.saveRevision(state, Date.now());
    this.peers.broadcast({ type: 'snapshot', snapshot: roomSnapshot(state) });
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
        for (const socket of this.peers.liveSockets()) {
          const a = this.peers.getAttachment(socket);
          if (a.authenticated && a.role === 'host' && a.broadcastSession === tab) this.peers.send(socket, notice);
        }
      },
      (hidden) => {
        if (this.streams?.tab !== tab) return;
        const privateStreams = this.streams.snapshot();
        for (const socket of this.peers.liveSockets()) {
          const a = this.peers.getAttachment(socket);
          if (
            a.authenticated &&
            a.role === 'host' &&
            a.broadcastSession === tab &&
            (a.privateStreams !== privateStreams || hidden !== undefined)
          )
            this.peers.setAttachment(socket, {
              ...a,
              privateStreams,
              lastBroadcastPingAt: privateStreams
                ? hidden === undefined
                  ? (a.lastBroadcastPingAt ?? Date.now())
                  : Date.now()
                : undefined,
              broadcastWatchdog:
                !privateStreams || hidden === false ? undefined : hidden ? 'hidden' : a.broadcastWatchdog,
            });
        }
        const current = this.storage.read();
        if (current) void this.alarms.schedule(current).catch(() => {});
      },
      this.grantStorageAvailable ? this.grants : undefined,
      () => {
        if (this.streams?.tab !== tab) return;
        const current = this.storage.read();
        if (!current || current.status !== 'open') return;
        for (const socket of this.peers.liveSockets()) {
          const a = this.peers.getAttachment(socket);
          if (a.authenticated && a.role === 'host' && a.broadcastSession === tab)
            this.peers.send(socket, { type: 'snapshot', snapshot: roomSnapshot(current) });
        }
      }
    );
    for (const socket of this.peers.liveSockets()) {
      const a = this.peers.getAttachment(socket);
      if (a.authenticated && a.role === 'host' && a.broadcastSession === tab && a.privateStreams)
        this.streams.wake(a.privateStreams);
    }
    if (!hasRoomSource(state.mode, 'broadcast')) this.streams.pause();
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
    const state = this.storage.read();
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
      this.saveRevision(state, now);
      this.peers.broadcast(
        rosterUpdate(
          state,
          state.participants.filter((member, index) => member !== previous[index])
        )
      );
      if (admitted && state.participants.length > previous.length) {
        // Only new accounts trigger a lookup. Raw platform IDs never enter storage.
        const byIdentity = new Map(entries.map((entry, index) => [entry.identity, index]));
        for (const member of state.participants.slice(previous.length)) {
          const index = member.source ? byIdentity.get(member.identity) : undefined;
          if (index !== undefined) admitted(index, member.participantId);
        }
      }
      await this.alarms.schedule(state);
    } else if (hasReceipt) {
      // A zero grant only updates the bounded receipt history.
      this.writeState(state);
    }
    return result;
  }

  private applyRosterEffect(effect: RosterEffect): void {
    switch (effect.type) {
      case 'mode':
        if (!hasRoomSource(effect.mode, 'broadcast')) this.streams?.pause();
        if (!hasRoomSource(effect.mode, 'sharing')) this.peers.revokeGuests('sharing_disabled');
        break;
      case 'remove':
        this.streams?.removeProfile(effect.participantId);
        break;
      case 'reset':
        this.streams?.clear();
        if (!effect.broadcastOnly) this.peers.revokeGuests('roster_cleared');
        break;
      case 'save':
        break;
    }
  }

  private async handleRoster(socket: RoomWebSocket, message: RosterCommand): Promise<void> {
    const requestId = message.type === 'host.roster' ? undefined : message.requestId;
    if (needsEntryBoundary(message) && this.streams) {
      // Resolve pending digests before taking a snapshot, then revalidate the
      // owner and re-read the room. Other WebSocket events may interleave.
      try {
        await this.streams.flush();
      } catch {
        this.peers.sendError(socket, 'room_unavailable', 'Broadcast entries could not be confirmed.', requestId);
        return;
      }
      if (
        !this.peers.liveSockets().includes(socket) ||
        !this.peers.requireHost(socket, this.peers.getAttachment(socket), requestId)
      )
        return;
    }
    const state = this.storage.read();
    const now = Date.now();
    if (!state || state.status !== 'open' || now >= state.expiresAt) {
      this.peers.sendError(socket, 'room_closed', 'Room is closed', requestId);
      return;
    }
    const decision = applyRosterCommand(state, message, now);
    if (decision.type === 'ignore') return;
    if (decision.type === 'error') {
      if (decision.code === 'stale_roster')
        this.peers.send(socket, { type: 'snapshot', snapshot: roomSnapshot(state) });
      this.peers.sendError(socket, decision.code, decision.message, requestId);
      return;
    }
    this.saveRevision(state, now, decision.type === 'remove' || decision.type === 'reset' ? decision : undefined);
    this.applyRosterEffect(decision);
    this.peers.broadcast({ type: 'snapshot', snapshot: roomSnapshot(state) });
    // The browser rejects opens while its latest snapshot still disables broadcasting.
    if (decision.type === 'mode' && hasRoomSource(decision.mode, 'broadcast')) this.streams?.resume();
    await this.alarms.schedule(state);
  }

  private saveRevision(state: PersistedRoomState, now: number, change?: AvatarChange): void {
    state.revision++;
    state.updatedAt = now;
    refreshRoomExpiry(state, now);
    this.writeState(state, change);
  }

  private async handleRound(socket: RoomWebSocket, command: RoundCommand): Promise<void> {
    const state = this.storage.read();
    const requestId = 'requestId' in command ? command.requestId : undefined;
    if (!state) {
      this.peers.sendError(socket, 'room_not_found', 'Room was not found', requestId);
      return;
    }
    const now = Date.now();
    if (now >= state.expiresAt) {
      await this.expireRoom(state);
      this.peers.sendError(socket, 'room_expired', 'Room has expired', requestId);
      return;
    }
    const effect = applyRoundCommand(state, command, now, () => generateToken(9));
    switch (effect.type) {
      case 'error':
        return this.peers.sendError(socket, effect.code, effect.message, requestId);
      case 'resync':
        return this.peers.send(socket, { type: 'snapshot', snapshot: roomSnapshot(state) });
      case 'ignore':
        return;
      default:
        return this.commitRound(state, effect, now);
    }
  }

  private async commitRound(state: PersistedRoomState, effect: RoundChange, now: number): Promise<void> {
    let failed: PersistedSyncRequest[] = [];
    if (effect.type === 'finished' || effect.type === 'cancelled') {
      const id = effect.type === 'finished' ? effect.result.roundId : effect.roundId;
      failed = takeSyncRequests(state, (pending) => pending.roundId === id);
    }
    // Starting is an alarm transition, not renewed host activity.
    state.revision++;
    state.updatedAt = now;
    if (effect.type !== 'started') refreshRoomExpiry(state, now);
    this.writeState(state);
    for (const request of failed) this.failSyncRequest(request, 'round_not_running');
    // Keep schedule acknowledgement behind the durable alarm. A cancellation
    // or replacement can commit while the alarm is pending. Do not announce
    // the older world (or overwrite a newer playback sequence) in that case.
    await this.alarms.schedule(state);
    if (!this.storage.isCurrentRevision(state)) {
      const latest = this.storage.read();
      const current = latest?.scheduledRound;
      if (
        !latest ||
        !current ||
        current.roundId !== state.scheduledRound?.roundId ||
        current.status !== state.scheduledRound.status
      )
        return;
      if (effect.type === 'playback' && current.playbackSequence !== effect.round.playbackSequence) return;
      state = latest;
    }
    this.publishRound(state, effect);
  }

  private publishRound(state: PersistedRoomState, effect: RoundChange): void {
    switch (effect.type) {
      case 'finished':
        this.peers.broadcast({
          type: 'round.result',
          result: cloneResult(effect.result),
          snapshot: roomSnapshot(state),
        });
        return;
      case 'cancelled':
        this.peers.broadcast({
          type: 'round.cancelled',
          roundId: effect.roundId,
          reason: effect.reason,
          snapshot: roomSnapshot(state),
        });
        return;
      case 'playback': {
        const { roundId, playbackSequence, playbackEffectiveAt, playback } = effect.round;
        this.peers.broadcast({
          type: 'round.playback-control',
          roundId,
          controlSequence: playbackSequence,
          effectiveAt: playbackEffectiveAt,
          playback,
        });
        return;
      }
      case 'scheduled':
        this.peers.broadcast({
          type: 'round.scheduled',
          requestId: effect.requestId,
          round: cloneRound(state.scheduledRound ?? effect.round),
        });
        break;
      case 'started':
        this.peers.broadcast({ type: 'round.started', round: cloneRound(state.scheduledRound ?? effect.round) });
        break;
    }
    this.peers.broadcast({ type: 'snapshot', snapshot: roomSnapshot(state) });
  }

  private async handleClose(socket: RoomWebSocket): Promise<void> {
    const state = this.storage.read();
    if (!state) {
      this.peers.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    if (state.status === 'expired') {
      this.peers.sendError(socket, 'room_expired', 'Room has expired');
      return;
    }
    if (state.status === 'closed') {
      this.peers.send(socket, { type: 'snapshot', snapshot: roomSnapshot(state) });
      return;
    }

    this.closeRoomState(state, 'closed');
    this.notifyClosed(state, 'host_closed');
    await this.alarms.schedule(state);
  }

  private closeRoomState(state: PersistedRoomState, status: 'closed' | 'expired'): void {
    state.status = status;
    state.preparation = undefined;
    state.joinsOpen = false;
    const round = state.scheduledRound;
    if (round?.status === 'scheduled' || round?.status === 'running') round.status = 'cancelled';
    const pending = state.pendingSyncRequests;
    state.pendingSyncRequests = [];
    state.revision++;
    state.updatedAt = Date.now();
    state.hostDisconnectCheckAt = undefined;
    this.writeState(state, status === 'closed' ? { type: 'reset', broadcastOnly: false } : undefined);
    this.disposeStreams();
    for (const request of pending) this.failSyncRequest(request, 'room_closed');
  }

  private notifyClosed(state: PersistedRoomState, reason: 'host_closed' | 'expired'): void {
    this.peers.broadcast({ type: 'room.closed', reason, snapshot: roomSnapshot(state) });
    for (const socket of this.peers.liveSockets()) {
      this.peers.setAttachment(socket, { role: 'unknown', authenticated: false });
      this.peers.safeClose(socket, 4002, reason === 'expired' ? 'room expired' : 'room closed');
    }
  }

  private async handleLeave(socket: RoomWebSocket, attachment: SocketAttachment): Promise<void> {
    if (!attachment.authenticated || attachment.role !== 'guest' || !attachment.participantId) {
      this.peers.sendError(socket, 'not_authenticated', 'Guest authentication is required');
      return;
    }
    const state = this.storage.read();
    if (!state) {
      this.peers.sendError(socket, 'room_not_found', 'Room was not found');
      return;
    }
    const participantIndex = state.participants.findIndex(
      (participant) => participant.participantId === attachment.participantId
    );
    if (participantIndex < 0) {
      this.peers.setAttachment(socket, { role: 'guest', authenticated: false });
      this.peers.safeClose(socket, 1000, 'left');
      return;
    }

    const [removed] = state.participants.splice(participantIndex, 1);
    const failed = takeSyncRequests(state, (pending) => pending.participantId === attachment.participantId);
    this.saveRevision(state, Date.now(), { type: 'remove', order: removed.order });
    for (const request of failed) this.failSyncRequest(request, 'round_not_running');
    this.peers.setAttachment(socket, { role: 'guest', authenticated: false });
    this.peers.broadcast({ type: 'snapshot', snapshot: roomSnapshot(state) });
    this.peers.safeClose(socket, 1000, 'left');
    await this.alarms.schedule(state);
  }

  private expireRoom(state: PersistedRoomState): Promise<void> {
    if (this.expiration) return this.expiration;
    this.expiration = this.finishExpiration(state).finally(() => {
      this.expiration = undefined;
    });
    return this.expiration;
  }

  private async finishExpiration(state: PersistedRoomState): Promise<void> {
    if (state.status !== 'expired') {
      this.closeRoomState(state, 'expired');
      this.notifyClosed(state, 'expired');
    }
    // A failed alarm deletion must not write an expired snapshot back over
    // a new room created while the deletion was pending. A retry is safe.
    if (this.grantStorageAvailable) await this.grants.clear();
    this.storage.delete();
    await this.alarms.clear();
  }

  private failSyncRequest(pending: PersistedSyncRequest, reason: SharedRoomSyncFailureReason): void {
    const guestSocket = this.peers.findGuestSocket(pending.participantId);
    if (!guestSocket) return;
    this.sendCatchupFailed(guestSocket, pending.requestId, pending.roundId, reason);
  }

  private sendCatchupFailed(
    socket: RoomWebSocket,
    requestId: string,
    roundId: string,
    reason: SharedRoomSyncFailureReason
  ): void {
    const attachment = this.peers.getAttachment(socket);
    if (
      !attachment.authenticated ||
      attachment.role !== 'guest' ||
      !attachment.participantId ||
      !attachment.supportsPhysicsTickCatchUp ||
      !(SHARED_ROOM_SYNC_FAILURE_REASONS as readonly string[]).includes(reason)
    ) {
      return;
    }
    this.peers.send(socket, { type: 'round.catchup-failed', requestId, roundId, reason });
  }
}
