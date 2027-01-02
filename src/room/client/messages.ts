import type { RoomServerMessage } from '../../sharedRoomProtocol';
import { handleRoomMessages } from './roomMessages';
import { handleRoundMessages } from './roundMessages';
import type { MessageContext } from './state';
import { handleSystemMessages } from './systemMessages';

/** Dispatch already validated messages after checking their room identity. */
export function dispatchRoomMessage(
  context: MessageContext,
  message: RoomServerMessage,
  resolve: () => void,
  reject: (error: Error) => void
): void {
  if ('snapshot' in message && message.snapshot.roomCode !== context.roomCode) return;
  switch (message.type) {
    case 'room.avatars':
    case 'roster.update':
    case 'snapshot':
    case 'joined':
      handleRoomMessages(context, message, resolve);
      return;
    case 'round.scheduled':
    case 'round.started':
    case 'round.sync-request':
    case 'round.catchup':
    case 'round.catchup-failed':
    case 'round.playback-control':
    case 'round.result':
    case 'round.cancelled':
      handleRoundMessages(context, message);
      return;
    case 'broadcast.activity':
    case 'broadcast.direct':
    case 'broadcast.status':
    case 'broadcast.warning':
    case 'room.closed':
    case 'pong':
    case 'error':
      handleSystemMessages(context, message, reject);
      return;
    case 'connection':
      return;
    default:
      void (message satisfies never);
  }
}
