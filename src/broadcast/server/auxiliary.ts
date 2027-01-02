import { connectDirect } from '../directConnect';
import type { Platform } from '../platforms';
import { closeSocket, type SocketUpgrade, type WorkerSocket } from '../providers/socket';
import { chzzkSession } from './chzzk';
import { reply } from './http';
import { toonationRpc } from './toonation';
import { twitchRpc } from './twitchStream';
import type { BroadcastConnection } from './types';

/** Upgrade only the provider destinations accepted by the shared connectors. */
const upgradeAuxiliary: SocketUpgrade = async (url, signal) => {
  const target = new URL(url);
  const trusted =
    target.hostname === 'eventsub.wss.twitch.tv' ||
    target.hostname === 'ws.toon.at' ||
    target.hostname.endsWith('.nchat.naver.com');
  if (!trusted || target.protocol !== 'wss:' || target.username || target.password || target.port || target.hash)
    throw new Error('Invalid socket URL');
  target.protocol = 'https:';
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const deadline = setTimeout(abort, 15_000);
  try {
    const response = await fetch(target.toString(), {
      headers: { Upgrade: 'websocket' },
      redirect: 'manual',
      signal: controller.signal,
    });
    const socket = (response as Response & { webSocket?: WorkerSocket }).webSocket;
    if (response.status !== 101 || !socket || controller.signal.aborted) {
      if (socket) closeSocket(socket);
      throw new Error('Socket upgrade failed');
    }
    return socket;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
  }
};

/** Open an auxiliary provider connection for the lifetime of the supplied signal. */
export function openAuxiliary(source: Platform, options: BroadcastConnection): void | Promise<void> {
  if (options.signal.aborted) return;
  const lifetime = new AbortController();
  const abort = () => {
    lifetime.abort();
    options.signal.removeEventListener('abort', abort);
  };
  options.signal.addEventListener('abort', abort, { once: true });
  const connection: BroadcastConnection = { ...options, signal: lifetime.signal };
  const fail = (reason: Parameters<BroadcastConnection['onError']>[0]) => {
    if (lifetime.signal.aborted) return;
    abort();
    if (!options.signal.aborted) options.onError(reason);
  };
  const rpc = async (action: string, data: Record<string, unknown>): Promise<Response> => {
    if (lifetime.signal.aborted) return reply(502);
    if (source === 'twitch') return twitchRpc(connection, action, data);
    if (source === 'toonation') return toonationRpc(connection, action, data);
    if (
      action === 'subscribe' &&
      !((data.event === 'chat' && options.chat) || (data.event === 'donation' && options.donation))
    )
      return reply(403);
    return chzzkSession(action, { ...data, accessToken: options.accessToken }, lifetime.signal);
  };
  try {
    const opening = connectDirect(
      source,
      {
        ...options,
        signal: lifetime.signal,
        onReady: () => {
          if (!lifetime.signal.aborted) options.onReady();
        },
        onEvent: (event) => {
          if (!lifetime.signal.aborted) options.onEvent(event);
        },
        onError: fail,
      },
      rpc,
      upgradeAuxiliary
    );
    if (opening) return opening.catch(() => fail('network'));
  } catch {
    fail('network');
  }
}
