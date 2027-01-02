import type { BroadcastEvent } from './types';

const DELIMITER = '\x0c';
const MAX_PACKET_BYTES = 65_536;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export type SoopPacket = { code: number; retCode: number; fields: string[] };

/** SOOP uses an ASCII header followed by UTF-8 fields separated by form feed. */
export function encodeSoopPacket(code: number, fields: readonly string[] = [], retCode = 0): ArrayBuffer {
  if (!Number.isInteger(code) || code < 0 || code > 9999 || !Number.isInteger(retCode) || retCode < 0 || retCode > 99)
    throw new Error('Invalid SOOP packet');
  if (fields.some((field) => typeof field !== 'string' || field.includes(DELIMITER)))
    throw new Error('Invalid SOOP field');
  const body = encoder.encode(fields.length ? `${DELIMITER}${fields.join(DELIMITER)}${DELIMITER}` : DELIMITER);
  if (body.byteLength + 14 > MAX_PACKET_BYTES) throw new Error('SOOP packet too large');
  const header = encoder.encode(
    `\x1b\t${String(code).padStart(4, '0')}${String(body.byteLength).padStart(6, '0')}${String(retCode).padStart(2, '0')}`
  );
  const result = new Uint8Array(header.length + body.length);
  result.set(header);
  result.set(body, header.length);
  return result.buffer;
}

export function decodeSoopPacket(input: unknown): SoopPacket | null {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input instanceof Uint8Array ? input : null;
  if (
    !bytes ||
    bytes.length < 15 ||
    bytes.length > MAX_PACKET_BYTES ||
    bytes[0] !== 27 ||
    bytes[1] !== 9 ||
    bytes[14] !== 12
  )
    return null;
  // Header digits are ASCII. A negative two-byte return code signals rejection.
  const header = String.fromCharCode(...bytes.subarray(2, 14));
  if (!/^\d{10}(?:\d{2}|-\d)$/.test(header)) return null;
  const code = Number(header.slice(0, 4));
  const size = Number(header.slice(4, 10));
  const retCode = Number(header.slice(10, 12));
  if (size !== bytes.length - 14) return null;
  try {
    const body = decoder.decode(bytes.subarray(15));
    const fields = body.endsWith(DELIMITER) ? body.slice(0, -1).split(DELIMITER) : body ? body.split(DELIMITER) : [];
    if (fields.length > 128) return null;
    return { code, retCode, fields };
  } catch {
    return null;
  }
}

function token(value: string): string {
  if (!value || value.length > 4096 || /\p{Cc}/u.test(value)) throw new Error('Invalid SOOP field');
  return value;
}

export function soopLogin(accessToken: string): ArrayBuffer {
  return encodeSoopPacket(16, [token(accessToken), '16']);
}

export function soopJoin(chatNo: string, ticket: string, clientId: string, secret: string): ArrayBuffer {
  const log =
    'log\x11' +
    [
      ['is_chat_sdk', 'true'],
      ['sdk_client_id', token(clientId)],
      ['sdk_client_secret', token(secret)],
    ]
      .map(([key, value]) => `\x06&\x06${key}\x06=\x06${value}`)
      .join('') +
    '\x12access_system\x11html5\x12';
  return encodeSoopPacket(2, [token(chatNo), token(ticket), '5', '', log]);
}

export function soopKeepAlive(): ArrayBuffer {
  return encodeSoopPacket(0);
}

function userId(value: string | undefined): value is string {
  return !!value && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !/^(?:0|anonymous|null|undefined)$/i.test(value);
}
function nickname(value: string | undefined): value is string {
  return !!value && !!value.trim() && value.length <= 64 && !/[\p{Cc}]/u.test(value);
}
function amount(value: string | undefined): number | null {
  if (!value || !/^\d{1,10}$/.test(value)) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count > 0 && count <= 1_000_000_000 ? count : null;
}

function chatReceipt(fields: string[]): string {
  const value = JSON.stringify(fields);
  if (value.length <= 1017) return `soop:5:${value}`;
  // Keep unusually escaped messages within the event ID limit.
  let first = 2166136261;
  let second = 5381;
  for (let i = 0; i < value.length; i++) {
    first = Math.imul(first ^ value.charCodeAt(i), 16777619);
    second = Math.imul(second, 33) ^ value.charCodeAt(i);
  }
  return `soop:5:${fields[0]}:${first >>> 0}:${second >>> 0}`;
}

function localFlag(value: string | undefined): boolean {
  return value === undefined || value === '' || Number(value) === 0;
}

/** Interpret only live, local-channel chat and gift services documented by the SDK. */
export function soopEvent(
  packet: SoopPacket,
  broadcasterId: string,
  includeVideo: boolean,
  includeAd: boolean
): BroadcastEvent | null {
  if (packet.retCode !== 0 || !userId(broadcasterId)) return null;
  const f = packet.fields;
  if (packet.code === 5) {
    const text = f[0]?.replace(/\r/g, '');
    if (
      !userId(f[1]) ||
      !nickname(f[5]) ||
      typeof text !== 'string' ||
      !text ||
      text.length > 500 ||
      /[\p{Cc}]/u.test(text)
    )
      return null;
    return {
      type: 'chat',
      userId: f[1],
      displayName: f[5],
      text,
      eventId: chatReceipt([f[1], f[5], text, f[7]?.slice(0, 32) ?? '', f[10]?.slice(0, 32) ?? '']),
    };
  }
  let channel: string | undefined;
  let sender: string | undefined;
  let name: string | undefined;
  let count: string | undefined;
  let fan: string | undefined;
  if (packet.code === 18) {
    [channel, sender, name, count, fan] = f;
  } else if (packet.code === 105 && includeVideo && localFlag(f[8])) {
    [channel, sender, name, count, fan] = f.slice(1);
  } else if (packet.code === 87 && includeAd && localFlag(f[13])) {
    [channel, sender, name] = f.slice(1);
    count = f[9];
    fan = f[10];
  } else return null;
  const value = amount(count);
  if (channel !== broadcasterId || !userId(sender) || !nickname(name) || value === null) return null;
  // The SDK exposes no receipt ID for these services. This fingerprint allows
  // short-window duplicate suppression by the connection owner.
  const eventId = `soop:${packet.code}:${JSON.stringify([channel, sender, name, value, fan?.slice(0, 64)])}`;
  return { type: 'donation', eventId, userId: sender, displayName: name, amount: value };
}
