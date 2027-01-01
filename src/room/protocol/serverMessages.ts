import type { RoomServerMessage } from '../../sharedRoomProtocol';
import { decodeByType, type MessageDecoders } from './dispatch';
import { isRecord } from './guards';
import { roomDecoders } from './roomMessages';
import { roundDecoders } from './roundMessages';
import { systemDecoders } from './systemMessages';

const decoders: MessageDecoders<RoomServerMessage> = { ...roomDecoders, ...roundDecoders, ...systemDecoders };

/** Invalid and future messages are ignored. */
export function parseRoomServerMessage(value: unknown): RoomServerMessage | null {
  return isRecord(value) ? decodeByType<RoomServerMessage>(value, decoders) : null;
}
