import type { BroadcastEvent } from '../types';
import type { PlatformService } from './authorization';
import { boundedText, field, object, reply } from './http';

interface OverlaySocket extends WebSocket {
  accept(): void;
}

export const toonation: PlatformService = {
  registered: () => true,
  async handle(request, _env, action, data) {
    return action === 'listen' ? openOverlay(data.url, request.signal) : reply(404);
  },
};

// Interoperability with the integrated alert box, not a public webhook API.
// Keep both destinations fixed. A supplied URL must never become an arbitrary
// fetch/redirect target, and neither the widget key nor its payload leaves here.
export function alertboxUrl(input: unknown): string | null {
  if (!field(input, 1024)) return null;
  const key = /^https:\/\/toon\.at\/widget\/alertbox\/([A-Za-z0-9_-]{1,512})\/?(?:[?#].*)?$/.exec(input)?.[1];
  return key ? `https://toon.at/widget/alertbox/${key}` : null;
}

export function overlaySocketUrl(html: string): string | null {
  if (html.includes('widget_malformed_url_desc')) return null;
  const normalized = html.replace(/\\u0022|\\\\"|\\"/gi, '"').replace(/\\\//g, '/');
  const payload = /"payload"\s*:\s*"([a-zA-Z0-9_/.+=~%-]{1,4096})"/.exec(normalized)?.[1];
  if (!payload || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(payload)) return null;
  // Relative path data only, even if a future widget supplies an absolute URL.
  return `https://ws.toon.at/${payload}`;
}

export function parseAlert(frame: unknown): BroadcastEvent | null {
  if (typeof frame !== 'string' || frame.length > 65536 || frame[0] !== '{') return null;
  let envelope;
  try {
    envelope = object(JSON.parse(frame));
  } catch {
    return null;
  }
  if (envelope.code !== 101) return null;
  const content = object(envelope.content);
  const { name, account, hideinfo } = content;
  if (
    (hideinfo !== undefined && hideinfo !== 0 && hideinfo !== '0' && hideinfo !== false) ||
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 128
  )
    return null;
  const userId =
    typeof account === 'number' && Number.isSafeInteger(account) && account > 0 ? String(account) : account;
  if (!field(userId, 256) || /^(?:0|-1|anonymous|null|undefined)$/i.test(userId)) return null;
  const amount =
    typeof content.amount === 'string' && /^\d+$/.test(content.amount) ? Number(content.amount) : content.amount;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return null;
  const receipt = content.donation_id ?? envelope.event_id;
  const eventId =
    field(receipt, 200) || (typeof receipt === 'number' && Number.isSafeInteger(receipt) && receipt > 0)
      ? `receipt:${String(receipt)}`
      : crypto.randomUUID();
  return { type: 'donation', eventId, userId, displayName: name.trim(), amount };
}

/** A cancellable, single-host NDJSON response. No room snapshots or alert text. */
export function overlayEvents(socket: OverlaySocket, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  let stop: () => void = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let done = false;
      let lastReply = Date.now();
      const write = (event: object) => {
        if (done) return;
        try {
          if ((controller.desiredSize ?? 0) < -128) {
            stop();
            return;
          }
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          stop();
        }
      };
      const send = (message: string) => {
        try {
          socket.send(message);
        } catch {
          stop();
        }
      };
      const onMessage = (event: MessageEvent) => {
        if (done) return;
        lastReply = Date.now();
        if (event.data === '#ping') {
          send('#pong');
          return;
        }
        if (event.data === '#pong') return;
        if (event.data === '#block') {
          write({ type: 'denied' });
          stop();
          return;
        }
        const alert = parseAlert(event.data);
        if (alert) write(alert);
      };
      const timer = setInterval(() => {
        if (Date.now() - lastReply > 60000) {
          stop();
          return;
        }
        send('#ping');
        write({ type: 'heartbeat' });
      }, 12000);
      stop = () => {
        if (done) return;
        done = true;
        clearInterval(timer);
        signal.removeEventListener('abort', stop);
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('error', stop);
        socket.removeEventListener('close', stop);
        try {
          socket.close(1000, 'done');
        } catch {
          /* peer already closed */
        }
        try {
          controller.close();
        } catch {
          /* HTTP client cancelled */
        }
      };
      socket.addEventListener('message', onMessage);
      socket.addEventListener('error', stop);
      socket.addEventListener('close', stop);
      signal.addEventListener('abort', stop, { once: true });
      try {
        socket.accept();
        if (signal.aborted) stop();
        else write({ type: 'ready' });
      } catch {
        stop();
      }
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

export async function openOverlay(input: unknown, signal: AbortSignal): Promise<Response> {
  const url = alertboxUrl(input);
  if (!url) return reply(400, { error: 'overlay' });
  const page = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    cache: 'no-store',
  });
  if (!page.ok) return reply(page.status >= 500 ? 502 : 400, { error: 'overlay' });
  const endpoint = overlaySocketUrl(await boundedText(page, 2 * 1024 * 1024));
  if (!endpoint) return reply(422, { error: 'overlay' });
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 12000);
  try {
    const response = (await fetch(endpoint, {
      headers: { Upgrade: 'websocket' },
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout.signal]),
    })) as Response & { webSocket?: OverlaySocket };
    if (response.status !== 101 || !response.webSocket) return reply(502, { error: 'network' });
    return overlayEvents(response.webSocket, signal);
  } finally {
    clearTimeout(timer);
  }
}
