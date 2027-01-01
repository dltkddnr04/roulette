import { applyRosterUpdate, type RoomServerMessage, type RoomSnapshot } from '../../sharedRoomProtocol';
import { adoptSnapshot, type MessageContext, updateOwnDisplayName } from './state';
import { forgetHost, rememberGuest, rememberHost } from './storage';

type AvatarPage = Extract<RoomServerMessage, { type: 'room.avatars' }>;
type RosterUpdate = Extract<RoomServerMessage, { type: 'roster.update' }>;
type SnapshotMessage = Extract<RoomServerMessage, { type: 'snapshot' | 'joined' }>;

function handleAvatarPage(context: MessageContext, message: AvatarPage): void {
  const { state } = context;
  if (!state.sawSnapshot || !state.watchingAvatars) return;
  if (!message.more) {
    context.emit(message);
    return;
  }
  const owner = state.socket;
  const nextPage = () => {
    if (!state.disposed && owner === state.socket && owner?.readyState === WebSocket.OPEN && state.sawSnapshot)
      context.send({ type: 'avatar.sync' });
  };
  context.emit({ ...message, nextPage });
}

function handleRosterUpdate(context: MessageContext, message: RosterUpdate): void {
  const { state } = context;
  if (!state.sawSnapshot || !state.snapshot) return;
  const next = applyRosterUpdate(state.snapshot, message);
  if (!next) {
    // A missed update is recoverable. Reauthenticate for a full roster.
    state.socket?.close(4000, 'resync roster');
    return;
  }
  if (next === state.snapshot) return;
  state.snapshot = next;
  // Full snapshots must not replay QR joins.
  if (context.role === 'host') {
    for (const member of message.members) {
      if (!member.source) context.emit({ type: 'qr.join', displayName: member.displayName });
    }
  }
  if (state.rosterTimer !== null) return;
  // Rebuild the pre-race world at most once per burst of admissions.
  state.rosterTimer = window.setTimeout(() => {
    state.rosterTimer = null;
    if (state.sawSnapshot && state.snapshot && !state.disposed)
      context.emit({ type: 'snapshot', snapshot: state.snapshot });
  }, 60);
}

function applySnapshot(context: MessageContext, snapshot: RoomSnapshot): boolean {
  const { state } = context;
  const previousMode = state.snapshot?.mode;
  if (!adoptSnapshot(state, context.roomCode, snapshot)) return false;
  context.cancelRosterTimer();
  if (context.role === 'host' && previousMode !== snapshot.mode) {
    // A dormant login belongs to this tab only.
    if (snapshot.mode === 'standby') {
      forgetHost(context.roomCode, context.hostToken);
    } else if (previousMode === 'standby' && context.hostToken) {
      rememberHost(context.roomCode, context.hostToken);
    }
  }
  return true;
}

function finishHandshake(context: MessageContext, snapshot: RoomSnapshot): void {
  const { state } = context;
  if (state.pendingPreparation && snapshot.preparation?.id === state.pendingPreparation.id)
    state.pendingPreparation.resolve(snapshot);
  updateOwnDisplayName(state, snapshot);
  const syncAvatars = state.watchingAvatars && !state.sawSnapshot;
  state.sawSnapshot = true;
  context.setConnected();
  if (syncAvatars && !state.disposed) context.send({ type: 'avatar.sync' });
  context.flushPendingResult();
}

function handleSnapshot(context: MessageContext, message: SnapshotMessage, resolve: () => void): void {
  const { state } = context;
  // Only joined completes a guest handshake, even if a broadcast arrived first.
  if (message.type === 'joined') {
    if (context.role !== 'guest') return;
    state.participantId = message.participantId;
    state.resumeToken = message.resumeToken;
    rememberGuest(context.roomCode, message.participantId, message.resumeToken);
  }
  const accepted = applySnapshot(context, message.snapshot);
  // A stale snapshot is not proof that a reconnect still owns the old round.
  if (context.role === 'host' && !accepted) return;
  if (context.role === 'guest' && !state.sawSnapshot && message.type !== 'joined') return;
  const snapshot = state.snapshot;
  if (!snapshot) return;
  finishHandshake(context, snapshot);
  if (message.type === 'joined') context.emit({ type: 'joined', participantId: message.participantId, snapshot });
  else if (accepted) context.emit({ type: 'snapshot', snapshot });
  resolve();
}

export function handleRoomMessages(
  context: MessageContext,
  message: AvatarPage | RosterUpdate | SnapshotMessage,
  resolve: () => void
): void {
  switch (message.type) {
    case 'room.avatars':
      handleAvatarPage(context, message);
      return;
    case 'roster.update':
      handleRosterUpdate(context, message);
      return;
    case 'snapshot':
    case 'joined':
      handleSnapshot(context, message, resolve);
  }
}
