import type { StreamSettings } from './control';
import { connectDirect } from './directConnect';
import type { DirectNotice, DirectPacket } from './directProtocol';
import { type Platform, platforms } from './platforms';
import type { BroadcastEvent } from './providers/types';
import { parseCommands } from './rules';

type Command =
  | { op: 'open'; source: Platform; settings: StreamSettings }
  | { op: 'configure'; settings: StreamSettings }
  | { op: 'probe'; serial: number }
  | Extract<DirectNotice, { op: 'result' }>;

const scope = self as unknown as {
  postMessage(packet: DirectPacket): void;
  onmessage: ((message: MessageEvent<Command>) => void) | null;
};
const abort = new AbortController();
const pending = new Map<
  number,
  {
    resolve(response: Response): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }
>();
let seq = 0;
let source: Platform | undefined;
let settings: StreamSettings | undefined;
let commands: string[] = [];
let openingTimeout: ReturnType<typeof setTimeout> | undefined;
let ready = false;
let probe: number | undefined;

function emit(packet: DirectPacket): void {
  if (!abort.signal.aborted) scope.postMessage(packet);
}

function stop(): void {
  abort.abort();
  clearTimeout(openingTimeout);
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error('Connection closed'));
  }
  pending.clear();
}

function rpc(method: string, data: Record<string, unknown>): Promise<Response> {
  if (abort.signal.aborted || pending.size >= 16) return Promise.reject(new Error('Request unavailable'));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Request timed out'));
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    emit({ op: 'rpc', seq: id, method, data });
  });
}

function receive(event: BroadcastEvent): void {
  if (!settings || !source || abort.signal.aborted) return;
  const participation = settings.participation ?? settings;
  if (event.type === 'chat') {
    if (!platforms[source].chat || !participation.chat || !commands.includes(event.text.trim().toLowerCase())) return;
  } else if (!participation.donation || !Number.isSafeInteger(event.amount) || event.amount < 1) return;
  emit({ op: 'event', event });
}

function configure(next: StreamSettings): void {
  settings = next;
  commands = parseCommands(next.commands);
}

scope.onmessage = ({ data: message }) => {
  if (abort.signal.aborted) return;
  if (message.op === 'configure') {
    configure(message.settings);
    return;
  }
  if (message.op === 'probe') {
    if (Number.isSafeInteger(message.serial) && message.serial >= 0) probe = message.serial;
    return;
  }
  if (message.op === 'result') {
    const request = pending.get(message.seq);
    if (!request) return;
    pending.delete(message.seq);
    clearTimeout(request.timer);
    try {
      const body = [204, 205, 304].includes(message.status) ? null : message.body;
      request.resolve(new Response(body, { status: message.status }));
    } catch {
      request.reject(new Error('Invalid response'));
    }
    return;
  }
  if (message.op !== 'open' || source) return;
  source = message.source;
  configure(message.settings);
  const fail = () => {
    emit({ op: 'error', reason: 'network' });
    stop();
  };
  openingTimeout = setTimeout(fail, 30000);
  try {
    const opening = connectDirect(
      source,
      {
        chat: platforms[source].chat,
        donation: platforms[source].donation,
        includeVideo: () => settings?.includeVideo === true,
        signal: abort.signal,
        onEvent: receive,
        onHealthy: () => {
          if (!ready || probe === undefined) return;
          emit({ op: 'healthy', serial: probe });
          probe = undefined;
        },
        onReady: () => {
          ready = true;
          clearTimeout(openingTimeout);
          emit({ op: 'ready' });
        },
        onError: (reason) => {
          emit({ op: 'error', reason });
          stop();
        },
      },
      rpc
    );
    void Promise.resolve(opening).catch(fail);
  } catch {
    fail();
  }
};
