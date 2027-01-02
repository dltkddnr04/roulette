import type { RoomServerMessage } from '../../sharedRoomProtocol';
import { ROOM_VERSION_ERROR } from '../../sharedRoomProtocol';
import type { MessageContext } from './state';
import { adoptSnapshot, recordClockSample } from './state';
import { forgetGuest } from './storage';

type Message = Extract<
  RoomServerMessage,
  {
    type:
      | 'broadcast.direct'
      | 'broadcast.activity'
      | 'broadcast.status'
      | 'broadcast.warning'
      | 'room.closed'
      | 'pong'
      | 'error';
  }
>;

export function handleSystemMessages(context: MessageContext, message: Message, reject: (error: Error) => void): void {
  const { state } = context;
  switch (message.type) {
    case 'broadcast.activity':
    case 'broadcast.direct':
    case 'broadcast.status':
    case 'broadcast.warning':
      if (context.role === 'host') context.emit(message);
      break;
    case 'room.closed': {
      const snapshot = adoptSnapshot(state, context.roomCode, message.snapshot);
      if (!snapshot) return;
      state.pendingResult = null;
      state.disposed = true;
      if (state.reconnectTimer !== null) window.clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
      context.cancelRosterTimer();
      context.emit({ type: 'closed', reason: message.reason, snapshot });
      state.socket?.close(4002, 'room closed');
      break;
    }
    case 'pong': {
      const receivedAt = Date.now();
      if (context.role === 'host' && message.streamIds)
        context.emit({
          type: 'broadcast.sync',
          ids: message.streamIds,
          ...(message.auxiliaryIds && { auxiliaryIds: message.auxiliaryIds }),
        });
      recordClockSample(state, message.clientSentAt, message.serverTime, receivedAt);
      break;
    }
    case 'error': {
      const reason = message.code === 'protocol_mismatch' ? ROOM_VERSION_ERROR : message.message;
      if (context.role === 'guest' && message.code === 'roster_cleared') {
        state.participantId = state.resumeToken = null;
        forgetGuest(context.roomCode);
      }
      context.emit({ type: 'error', code: message.code, message: reason });
      if (message.requestId) {
        if (state.pendingPreparation?.id === message.requestId) state.pendingPreparation.reject(new Error(reason));
        state.pendingSchedules.get(message.requestId)?.reject(new Error(reason));
        state.pendingSchedules.delete(message.requestId);
      }
      if (
        !state.sawSnapshot ||
        message.code === 'protocol_mismatch' ||
        (context.role === 'guest' && (message.code === 'sharing_disabled' || message.code === 'roster_cleared'))
      ) {
        state.disposed = true;
        reject(new Error(reason));
        state.socket?.close(4003, 'room authentication failed');
      }
      break;
    }
  }
}
