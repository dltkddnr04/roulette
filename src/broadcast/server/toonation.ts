import { alertboxUrl, connectToonation as connect, overlaySocketUrl, trustedSocket } from '../providers/toonation';
import { boundedText, reply } from './http';
import { upgradeSocket } from './socket';
import type { BroadcastConnection } from './types';

export { alertboxUrl, overlaySocketUrl, parseAlert } from '../providers/toonation';

async function resolveToonation(options: BroadcastConnection, signal: AbortSignal): Promise<Response> {
  const url = alertboxUrl(options.accessToken);
  if (!url || !options.donation) return reply(403);
  const page = await fetch(url, { redirect: 'error', signal, cache: 'no-store' });
  if (!page.ok) return reply(page.status >= 500 ? 502 : 403);
  const endpoint = overlaySocketUrl(await boundedText(page, 2 * 1024 * 1024));
  if (!endpoint) return reply(403);
  const target = new URL(endpoint);
  target.protocol = 'wss:';
  const socket = trustedSocket(target.toString());
  return socket ? reply(200, { url: socket }) : reply(403);
}

/** Resolve the configured widget on the server without exposing its original URL. */
export async function toonationRpc(
  options: BroadcastConnection,
  action: string,
  _data: Record<string, unknown>
): Promise<Response> {
  if (action !== 'socket') return reply(404);
  try {
    return await resolveToonation(options, options.signal);
  } catch {
    return reply(502);
  }
}

export function connectToonation(options: BroadcastConnection): Promise<void> {
  return connect(options, upgradeSocket, (signal) => resolveToonation(options, signal));
}
