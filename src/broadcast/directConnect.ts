import type { Platform } from './platforms';
import { connectChzzk } from './providers/chzzkStream';
import { object, type TwitchRequest } from './providers/http';
import { browserSocket, type SocketUpgrade } from './providers/socket';
import { connectToonation } from './providers/toonation';
import { connectTwitch } from './providers/twitchStream';
import type { BroadcastConnection } from './providers/types';

export type BroadcastRpc = (action: string, data: Record<string, unknown>) => Promise<Response>;

/** Connect from the host browser. Provider credentials remain on the server. */
export function connectDirect(
  source: Platform,
  options: Omit<BroadcastConnection, 'clientId' | 'accessToken'>,
  rpc: BroadcastRpc,
  upgrade: SocketUpgrade = browserSocket
): void | Promise<void> {
  if (source === 'chzzk') {
    return connectChzzk(options, (action, data) => rpc(action, data), upgrade);
  }
  if (source === 'toonation') return connectToonation(options, upgrade, () => rpc('socket', {}));
  const request: TwitchRequest = async (action, data, signal) => {
    if (signal.aborted) throw new Error('Cancelled');
    const response = await rpc(action, data);
    if (!response.ok || action !== 'validate') return { status: response.status, data: {} };
    return { status: response.status, data: object(await response.json()) };
  };
  return connectTwitch(options, request, upgrade);
}
