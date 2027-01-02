import { validLinkId } from '../../broadcast/control';
import {
  ROOM_VERSION_ERROR,
  type RoomServerMessage,
  SHARED_ROOM_MAX_TOKEN_LENGTH,
  SHARED_ROOM_PROTOCOL_VERSION,
} from '../../sharedRoomProtocol';
import { isBoundedString, isRecord, isSafeInteger } from '../protocol/guards';

const ROOM_TAG = 'room';
type RoomRole = 'unknown' | 'host' | 'guest';

export type SocketAttachment = Readonly<{
  role: RoomRole;
  broadcastSession?: string;
  privateStreams?: string;
  lastBroadcastPingAt?: number;
  broadcastWatchdog?: 'running' | 'stopped' | 'hidden';
  authenticated: boolean;
  // Undefined until this socket subscribes. -1 marks a completed initial sync.
  avatarCursor?: number;
  participantId?: string;
  supportsPhysicsTickCatchUp?: true;
}>;

export interface RoomWebSocket extends WebSocket {
  serializeAttachment?: (attachment: SocketAttachment & { protocolVersion: number }) => void;
  deserializeAttachment?: () => unknown;
}

export interface RoomConnections {
  acceptWebSocket(socket: RoomWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): RoomWebSocket[];
}

function attachmentRole(value: unknown): SocketAttachment {
  if (!isRecord(value)) return { role: 'unknown', authenticated: false };
  const role = value.role;
  const privateHost = role === 'host' && value.authenticated === true;
  const participantId = value.participantId;
  const supportsPhysicsTickCatchUp = value.supportsPhysicsTickCatchUp;
  if (
    (role !== 'unknown' && role !== 'host' && role !== 'guest') ||
    typeof value.authenticated !== 'boolean' ||
    (value.authenticated && (role === 'unknown' || (role === 'guest' && participantId === undefined))) ||
    (participantId !== undefined && !isBoundedString(participantId, SHARED_ROOM_MAX_TOKEN_LENGTH)) ||
    (supportsPhysicsTickCatchUp !== undefined && supportsPhysicsTickCatchUp !== true)
  ) {
    return { role: 'unknown', authenticated: false };
  }
  return {
    role,
    authenticated: value.authenticated,
    ...(isSafeInteger(value.avatarCursor) && value.avatarCursor >= -1 && { avatarCursor: value.avatarCursor }),
    ...(privateHost && typeof value.privateStreams === 'string' && { privateStreams: value.privateStreams }),
    ...(privateHost &&
      isSafeInteger(value.lastBroadcastPingAt) &&
      value.lastBroadcastPingAt > 0 && { lastBroadcastPingAt: value.lastBroadcastPingAt }),
    ...(privateHost &&
      (value.broadcastWatchdog === 'running' ||
        value.broadcastWatchdog === 'stopped' ||
        value.broadcastWatchdog === 'hidden') && {
        broadcastWatchdog: value.broadcastWatchdog,
      }),
    ...(role === 'host' && validLinkId(value.broadcastSession) && { broadcastSession: value.broadcastSession }),
    ...(typeof participantId === 'string' ? { participantId } : {}),
    ...(supportsPhysicsTickCatchUp === true ? { supportsPhysicsTickCatchUp: true as const } : {}),
  };
}

// Never keep a strong reference to a WebSocket. Hibernation replaces this
// instance and the runtime restores only the validated per-socket attachment.
export class RoomPeers {
  private readonly attachments = new WeakMap<RoomWebSocket, SocketAttachment>();
  constructor(private readonly connections: RoomConnections) {}

  accept(socket: RoomWebSocket): void {
    this.connections.acceptWebSocket(socket, [ROOM_TAG]);
    this.setAttachment(socket, { role: 'unknown', authenticated: false });
  }

  hostTab() {
    for (const socket of this.liveSockets()) {
      const a = this.getAttachment(socket);
      if (a.authenticated && a.role === 'host') return a.broadcastSession;
    }
    return undefined;
  }

  revokeGuests(code: 'sharing_disabled' | 'roster_cleared'): void {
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

  findCatchUpCapableHost(): RoomWebSocket | undefined {
    return this.liveSockets().find((socket) => {
      const attachment = this.getAttachment(socket);
      return attachment.authenticated && attachment.role === 'host' && attachment.supportsPhysicsTickCatchUp;
    });
  }

  findGuestSocket(participantId: string): RoomWebSocket | undefined {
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

  send(socket: RoomWebSocket, message: RoomServerMessage): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // A socket can disappear between getWebSockets() and send().
    }
  }

  sendError(socket: RoomWebSocket, code: string, message: string, requestId?: string): void {
    const error: RoomServerMessage = requestId
      ? { type: 'error', code, message, requestId }
      : { type: 'error', code, message };
    this.send(socket, error);
  }

  broadcast(message: RoomServerMessage, except?: RoomWebSocket): void {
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

  liveSockets(): RoomWebSocket[] {
    try {
      return this.connections
        .getWebSockets(ROOM_TAG)
        .filter((socket) => socket.readyState === undefined || socket.readyState === 1);
    } catch {
      return [];
    }
  }

  isHostConnected(): boolean {
    return this.liveSockets().some((socket) => {
      const attachment = this.getAttachment(socket);
      return attachment.authenticated && attachment.role === 'host';
    });
  }

  replaceOlder(current: RoomWebSocket, participantId?: string): void {
    for (const socket of this.liveSockets()) {
      if (socket === current) continue;
      const peer = this.getAttachment(socket);
      if (!peer.authenticated) continue;
      const sameOwner =
        participantId === undefined
          ? peer.role === 'host'
          : peer.role === 'guest' && peer.participantId === participantId;
      if (!sameOwner) continue;
      // A late message from the displaced connection can arrive before close.
      this.setAttachment(socket, { role: 'unknown', authenticated: false });
      this.safeClose(socket, 4001, 'replaced');
    }
  }

  requireHost(socket: RoomWebSocket, attachment: SocketAttachment, requestId?: string): boolean {
    if (attachment.authenticated && attachment.role === 'host') return true;
    this.sendError(socket, 'not_authenticated', 'Host authentication is required', requestId);
    return false;
  }

  setAttachment(socket: RoomWebSocket, attachment: SocketAttachment): boolean {
    const copy: SocketAttachment = {
      role: attachment.role,
      authenticated: attachment.authenticated,
      ...(attachment.avatarCursor !== undefined && { avatarCursor: attachment.avatarCursor }),
      ...(attachment.role === 'host' &&
        attachment.authenticated &&
        attachment.privateStreams && { privateStreams: attachment.privateStreams }),
      ...(attachment.role === 'host' &&
        attachment.authenticated &&
        attachment.lastBroadcastPingAt !== undefined && { lastBroadcastPingAt: attachment.lastBroadcastPingAt }),
      ...(attachment.role === 'host' &&
        attachment.authenticated &&
        attachment.broadcastWatchdog && { broadcastWatchdog: attachment.broadcastWatchdog }),
      ...(attachment.broadcastSession && { broadcastSession: attachment.broadcastSession }),
      ...(attachment.participantId ? { participantId: attachment.participantId } : {}),
      ...(attachment.supportsPhysicsTickCatchUp ? { supportsPhysicsTickCatchUp: true } : {}),
    };
    this.attachments.set(socket, copy);
    try {
      socket.serializeAttachment?.({ ...copy, protocolVersion: SHARED_ROOM_PROTOCOL_VERSION });
      return true;
    } catch {
      // Failure to persist a revocation must not resurrect the old principal
      // after hibernation. Do not keep this socket authorized in memory either.
      this.attachments.set(socket, { role: 'unknown', authenticated: false });
      this.safeClose(socket, 4003, 'room session unavailable');
      return false;
    }
  }

  getAttachment(socket: RoomWebSocket): SocketAttachment {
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

  safeClose(socket: RoomWebSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // The socket is already closed.
    }
  }
}
