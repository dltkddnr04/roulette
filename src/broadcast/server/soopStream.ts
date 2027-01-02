import type { BroadcastError } from '../control';
import { field, object, providerJson } from './http';
import { closeSocket, listenSocket, upgradeSoopSocket, type WorkerSocket } from './socket';
import { decodeSoopPacket, soopEvent, soopJoin, soopKeepAlive, soopLogin } from './soopProtocol';
import type { BroadcastConnection, BroadcastEvent } from './types';

const chatInfo = 'https://openapi.sooplive.com/broad/access/chatinfo';
type Room = { url: string; owner: string; broadNo: string; chatNo: string; ticket: string };

function decimal(value: unknown) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  const id = String(value);
  return /^[1-9]\d{0,19}$/.test(id) ? id : '';
}

export function soopRoom(value: unknown): Room | null {
  const row = object(value);
  const { id, chat_ip: ip, key } = row;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !field(key) || typeof ip !== 'string')
    return null;
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return null;
  const port = Number(decimal(row.chat_port)) + 1;
  const broadNo = decimal(row.broad_no);
  const chatNo = decimal(row.chat_no);
  if (!chatNo || !broadNo || port < 1024 || port > 65535) return null;
  const address = parts
    .map((octet) => Number(octet).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  return { owner: id, broadNo, chatNo, ticket: key, url: `wss://chat-${address}.sooplive.com:${port}/Websocket/${id}` };
}

// The SDK's callbacks have no guaranteed transaction ID. Suppress byte-equivalent
// gift identities during reconnects, but do not ban equal amounts indefinitely.
export class SoopReceipts {
  private readonly recent = new Map<string, number>();
  accept(broadNo: string, event: BroadcastEvent, now = Date.now()): BroadcastEvent | null {
    if (event.type === 'chat') return event;
    const key = `${broadNo}:${event.eventId}`;
    for (const [id, timestamp] of this.recent) {
      if (now - timestamp < 5000) break;
      this.recent.delete(id);
    }
    const last = this.recent.get(key);
    if (last !== undefined && now - last < 5000) return null;
    this.recent.delete(key);
    if (this.recent.size >= 2048) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(key, now);
    return { ...event, eventId: `${key}:${now}` };
  }
}

async function getRoom(options: BroadcastConnection): Promise<Room | BroadcastError> {
  const { status, data } = await providerJson(chatInfo, {
    method: 'POST',
    signal: options.signal,
    credentials: 'omit',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams({ access_token: options.accessToken }).toString(),
  });
  if (status === 401 || Number(data.result) === -1101) return 'auth';
  if (status === 403) return 'permission';
  if (status < 200 || status >= 300) return 'network';
  if (Number(data.result) <= 0) return Number(data.result) === -1 ? 'ended' : 'permission';
  if (!(Number(data.result) > 0) || !Array.isArray(data.data)) return 'network';
  if (!data.data.length) return 'ended';
  return soopRoom(data.data[0]) ?? 'unavailable';
}

function attach(
  socket: WorkerSocket,
  room: Room,
  options: BroadcastConnection,
  secret: string,
  receipts: SoopReceipts
) {
  let phase: 'login' | 'joining' | 'live' = 'login';
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const stop = (reason?: BroadcastError) => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    options.signal.removeEventListener('abort', abort);
    unlisten();
    closeSocket(socket);
    if (reason && !options.signal.aborted) options.onError(reason);
  };
  const abort = () => stop();
  const send = (frame: ArrayBuffer) => {
    try {
      socket.send(frame);
    } catch {
      stop('network');
    }
  };
  const receive = ({ data }: MessageEvent) => {
    if (stopped || options.signal.aborted) return;
    const packet = decodeSoopPacket(data);
    if (!packet) return;
    if (packet.retCode < 0) return stop('permission');
    if (packet.code === 88) return stop('ended');
    if (phase === 'login' && packet.code === 1) {
      phase = 'joining';
      try {
        send(soopJoin(room.chatNo, room.ticket, options.clientId, secret));
      } catch {
        return stop('permission');
      }
      if (!stopped) timer = setInterval(() => send(soopKeepAlive()), 60000);
      return;
    }
    if (phase === 'joining' && (packet.code === 2 || packet.code === 65)) {
      if (packet.code === 2 && (packet.fields[0] !== room.chatNo || packet.fields[1] !== room.owner))
        return stop('permission');
      phase = 'live';
      options.onReady();
      return;
    }
    if (phase !== 'live') return;
    const event = soopEvent(
      packet,
      room.owner,
      options.includeVideo?.() === true,
      options.includeAdBalloon?.() === true
    );
    if (!event || !options[event.type]) return;
    const accepted = receipts.accept(room.broadNo, event);
    if (accepted) options.onEvent(accepted);
  };
  const unlisten = listenSocket(socket, receive, () => stop('network'));
  options.signal.addEventListener('abort', abort, { once: true });
  try {
    socket.binaryType = 'arraybuffer';
    socket.accept();
    send(soopLogin(options.accessToken));
  } catch {
    stop('network');
  }
}

export async function connectSoop(options: BroadcastConnection, secret: string | undefined, receipts: SoopReceipts) {
  if (options.signal.aborted) return;
  if (!field(secret) || !field(options.clientId) || !field(options.accessToken)) return options.onError('auth');
  const room = await getRoom(options);
  if (options.signal.aborted) return;
  if (typeof room === 'string') return options.onError(room);
  const socket = await upgradeSoopSocket(room.url, options.signal);
  if (options.signal.aborted) return closeSocket(socket);
  attach(socket, room, options, secret, receipts);
}
