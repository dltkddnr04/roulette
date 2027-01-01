import {
  parseRoomClientMessage,
  ROOM_VERSION_ERROR,
  type RoomClientMessage,
  type RoomErrorMessage,
  SHARED_ROOM_MAX_MESSAGE_BYTES,
  SHARED_ROOM_PROTOCOL_VERSION,
  validateRoomReplay,
} from '../../sharedRoomProtocol';
import { isRecord } from '../protocol/guards';
import { isValidRequestId } from '../protocol/identity';

const encoder = new TextEncoder();

function tooLarge(text: string) {
  // At most three UTF-8 bytes per UTF-16 code unit. Pings and ordinary
  // commands need no allocation, but enforce the exact wire limit near it.
  return (
    text.length > SHARED_ROOM_MAX_MESSAGE_BYTES ||
    (text.length * 3 > SHARED_ROOM_MAX_MESSAGE_BYTES && encoder.encode(text).byteLength > SHARED_ROOM_MAX_MESSAGE_BYTES)
  );
}

export function decodeClientFrame(frame: string | ArrayBuffer): RoomClientMessage | RoomErrorMessage {
  if (typeof frame !== 'string')
    return { type: 'error', code: 'invalid_message', message: 'Only JSON text messages are supported' };
  if (tooLarge(frame))
    return { type: 'error', code: 'message_too_large', message: 'Message exceeds the room message limit' };
  let raw: unknown;
  try {
    raw = JSON.parse(frame);
  } catch {
    return { type: 'error', code: 'invalid_message', message: 'Message must be valid JSON' };
  }
  if (isRecord(raw) && raw.type === 'hello' && raw.protocolVersion !== SHARED_ROOM_PROTOCOL_VERSION) {
    return { type: 'error', code: 'protocol_mismatch', message: ROOM_VERSION_ERROR };
  }
  const parsed = parseRoomClientMessage(raw);
  if (parsed) return parsed;
  if (isRecord(raw)) {
    const correlation = isValidRequestId(raw.requestId) ? { requestId: raw.requestId } : {};
    if (raw.type === 'host.schedule' && !validateRoomReplay(raw.replay)) {
      return { type: 'error', code: 'invalid_replay', message: 'Replay descriptor is invalid', ...correlation };
    }
    if (raw.type === 'host.result') {
      return { type: 'error', code: 'invalid_winners', message: 'Winner list is invalid', ...correlation };
    }
  }
  return { type: 'error', code: 'invalid_message', message: 'Message does not match the room protocol' };
}
