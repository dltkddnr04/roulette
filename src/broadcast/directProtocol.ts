import type { BroadcastError } from './control';
import type { Platform } from './platforms';
import type { BroadcastEvent } from './providers/types';

type Fields = Record<string, unknown>;
export type DirectPacket =
  | { op: 'ready' }
  | { op: 'visibility'; serial: number; hidden: boolean }
  | { op: 'healthy'; serial: number }
  | { op: 'error'; reason: BroadcastError }
  | { op: 'rpc'; seq: number; method: string; data: Fields }
  | { op: 'event'; event: BroadcastEvent };
type Address = { type: 'broadcast.direct'; source: Platform; id: string; epoch: string };
export type DirectNotice =
  | (Address & { op: 'open'; refreshAfter?: number })
  | (Address & { op: 'result'; seq: number; status: number; body: string });

function fields(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function bounded(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function parseEvent(raw: unknown): BroadcastEvent | null {
  if (!fields(raw)) return null;
  const { userId, eventId, displayName, type, amount, text } = raw;
  if (!bounded(userId, 256) || !bounded(eventId, 1024) || !bounded(displayName, 256)) return null;
  const { occurredAt } = raw;
  const base = {
    userId,
    eventId,
    displayName,
    ...(typeof occurredAt === 'number' && Number.isSafeInteger(occurredAt) && occurredAt > 0 && { occurredAt }),
  };
  if (type === 'chat' && bounded(text, 256)) return { ...base, type, text };
  if (
    type === 'donation' &&
    typeof amount === 'number' &&
    Number.isSafeInteger(amount) &&
    amount > 0 &&
    amount <= 1_000_000_000
  )
    return { ...base, type, amount };
  return null;
}
export function parsePacket(input: unknown): DirectPacket | null {
  if (!fields(input)) return null;
  const { op, reason, seq, method, data } = input;
  const serial = input.serial;
  if (typeof serial === 'number' && Number.isSafeInteger(serial) && serial > 0) {
    if (op === 'healthy') return { op, serial };
    if (op === 'visibility' && typeof input.hidden === 'boolean') return { op, serial, hidden: input.hidden };
  }
  if (op === 'ready') return { op };
  if (
    op === 'error' &&
    (reason === 'network' ||
      reason === 'auth' ||
      reason === 'permission' ||
      reason === 'ended' ||
      reason === 'overlay' ||
      reason === 'unavailable')
  )
    return { op, reason };
  if (op === 'event') {
    const event = parseEvent(input.event);
    return event && { op, event };
  }
  if (op === 'rpc' && typeof seq === 'number' && Number.isSafeInteger(seq) && bounded(method, 24) && fields(data)) {
    const clean: Fields = {};
    for (const key of ['sessionId', 'sessionKey', 'event', 'type']) {
      if (data[key] !== undefined) {
        if (!bounded(data[key], 256)) return null;
        clean[key] = data[key];
      }
    }
    return { op, seq, method, data: clean };
  }
  return null;
}
export function parseDirectNotice(value: Fields, source: Platform, id: string): DirectNotice | null {
  const { epoch, op, refreshAfter, seq, status, body } = value;
  if (typeof epoch !== 'string' || !/^[a-f0-9]{32}$/.test(epoch)) return null;
  const base = { type: 'broadcast.direct' as const, source, id, epoch };
  if (op === 'open')
    return {
      ...base,
      op,
      ...(typeof refreshAfter === 'number' && refreshAfter > 0 && refreshAfter <= 2147483647 && { refreshAfter }),
    };
  if (
    op === 'result' &&
    typeof seq === 'number' &&
    Number.isSafeInteger(seq) &&
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 599 &&
    typeof body === 'string' &&
    body.length <= 16384
  )
    return { ...base, op, seq, status, body };
  return null;
}
