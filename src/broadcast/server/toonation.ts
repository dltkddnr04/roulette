import { isIntegerInRange } from '../../utils/validation';
import { acceptToonationDonation } from '../donationPolicy';
import { boundedText, field, object } from './http';
import { RecentEventIds } from './recentEventIds';
import { closeSocket, listenSocket, upgradeSocket, type WorkerSocket } from './socket';
import type { BroadcastConnection, BroadcastEvent } from './types';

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

// Widget revisions send either a numeric ID or an opaque string. Only an
// explicit receipt can identify the same delivery after a socket reconnect.
function alertId(value: unknown, limit: number): string | null {
  if (field(value, limit)) return value;
  return isIntegerInRange(value, 1) ? String(value) : null;
}

function visibleDonor(content: Record<string, unknown>) {
  const { name, account, hideinfo } = content;
  if (hideinfo !== undefined && hideinfo !== 0 && hideinfo !== '0' && hideinfo !== false) return null;
  if (typeof name !== 'string' || name.length > 128) return null;
  const displayName = name.trim();
  const userId = alertId(account, 256);
  if (!displayName || !userId || /^(?:0|-1|anonymous|null|undefined)$/i.test(userId)) return null;
  return { userId, displayName };
}

export function parseAlert(frame: unknown, includeVideo = false): BroadcastEvent | null {
  if (typeof frame !== 'string' || frame.length > 65536 || frame[0] !== '{') return null;
  let envelope;
  try {
    envelope = object(JSON.parse(frame));
  } catch {
    return null;
  }
  if (envelope.code !== 101) return null;
  const content = object(envelope.content);
  if (!acceptToonationDonation(envelope, content, includeVideo)) return null;
  const donor = visibleDonor(content);
  if (!donor) return null;
  const amount =
    typeof content.amount === 'string' && /^\d+$/.test(content.amount) ? Number(content.amount) : content.amount;
  if (!isIntegerInRange(amount, 1)) return null;
  const receipt = alertId(content.donation_id ?? envelope.event_id, 200);
  const eventId = receipt ? `receipt:${receipt}` : crypto.randomUUID();
  return { type: 'donation', eventId, ...donor, amount };
}

/**
 * Connect a confidential alertbox URL directly from the room server. The caller
 * owns reconnection. No URL, raw frame, or donation message is returned to the host.
 */
export async function connectToonation(options: BroadcastConnection): Promise<void> {
  const { signal } = options;
  if (signal.aborted) return;
  const url = alertboxUrl(options.accessToken);
  if (!url || !options.donation) {
    options.onError('overlay');
    return;
  }

  const controller = new AbortController();
  let socket: WorkerSocket | undefined;
  let detach: (() => void) | undefined;
  let stopped = false;
  const receipts = new RecentEventIds();
  let lastReply = Date.now();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let complete: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    complete = resolve;
  });

  function stop(reason?: Parameters<BroadcastConnection['onError']>[0]) {
    if (stopped) return;
    stopped = true;
    controller.abort();
    signal.removeEventListener('abort', abort);
    if (deadline !== undefined) clearTimeout(deadline);
    if (heartbeat !== undefined) clearInterval(heartbeat);
    detach?.();
    if (socket) closeSocket(socket);
    receipts.clear();
    try {
      if (reason && !signal.aborted) options.onError(reason);
    } finally {
      complete();
    }
  }
  function abort() {
    stop();
  }
  function send(message: string) {
    if (stopped || !socket) return;
    try {
      socket.send(message);
    } catch {
      stop('network');
    }
  }
  signal.addEventListener('abort', abort, { once: true });
  deadline = setTimeout(() => stop('network'), 15_000);

  async function start() {
    try {
      const page = await fetch(url as string, {
        redirect: 'error',
        signal: controller.signal,
        cache: 'no-store',
      });
      if (stopped) return;
      if (!page.ok) {
        stop(page.status >= 500 ? 'network' : 'overlay');
        return;
      }
      const endpoint = overlaySocketUrl(await boundedText(page, 2 * 1024 * 1024));
      if (stopped) return;
      if (!endpoint) {
        stop('overlay');
        return;
      }
      // overlaySocketUrl fixes the host and excludes URL delimiters in payload.
      const target = new URL(endpoint);
      target.protocol = 'wss:';
      const upgraded = await upgradeSocket(target.toString(), controller.signal);
      if (stopped) {
        closeSocket(upgraded);
        return;
      }
      socket = upgraded;
      detach = listenSocket(
        socket,
        (event) => {
          if (stopped) return;
          lastReply = Date.now();
          if (event.data === '#ping') {
            send('#pong');
          } else if (event.data === '#block') {
            stop('permission');
          } else if (event.data !== '#pong') {
            const alert = parseAlert(event.data, options.includeVideo?.());
            if (!alert) return;
            // Only provider-issued receipts are stable across redelivery.
            if (alert.eventId.startsWith('receipt:') && !receipts.accept(alert.eventId)) return;
            options.onEvent(alert);
          }
        },
        () => stop('network')
      );
      socket.accept();
      if (stopped) return;
      if (deadline !== undefined) clearTimeout(deadline);
      heartbeat = setInterval(() => {
        if (Date.now() - lastReply > 60_000) stop('network');
        else send('#ping');
      }, 12_000);
      options.onReady();
    } catch {
      stop('network');
    }
  }
  void start();
  await done;
}
