import type { RoomClientMessage } from '../../sharedRoomProtocol';
import { connectionDecoders } from './connectionMessages';
import { decodeByType, type MessageDecoders } from './dispatch';
import { isRecord } from './guards';
import { hostDecoders } from './hostMessages';

// The complete map makes new protocol discriminants a compile-time obligation.
const decoders: MessageDecoders<RoomClientMessage> = { ...connectionDecoders, ...hostDecoders };

/** Invalid or unknown client messages are discarded before authorization. */
export function parseRoomClientMessage(value: unknown): RoomClientMessage | null {
  return isRecord(value) ? decodeByType<RoomClientMessage>(value, decoders) : null;
}
