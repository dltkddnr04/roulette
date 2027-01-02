import type { Platform } from './platforms';
import { connectChzzk } from './providers/chzzkStream';
import { object, type TwitchRequest } from './providers/http';
import { browserSocket, type SocketUpgrade } from './providers/socket';
import { connectToonation } from './providers/toonation';
import { connectTwitch } from './providers/twitchStream';
import type { DirectConnection } from './providers/types';

export type BroadcastRpc = (action: string, data: Record<string, unknown>) => Promise<Response>;
type Connector = (options: DirectConnection, rpc: BroadcastRpc, upgrade: SocketUpgrade) => void | Promise<void>;

const receivers: Record<Platform, Connector> = {
  chzzk: (options, rpc, upgrade) => connectChzzk(options, (action, data) => rpc(action, data), upgrade),
  toonation: (options, rpc, upgrade) => connectToonation(options, upgrade, () => rpc('socket', {})),
  twitch: (options, rpc, upgrade) => {
    const request: TwitchRequest = async (action, data, signal) => {
      if (signal.aborted) throw new Error('Cancelled');
      const response = await rpc(action, data);
      if (!response.ok || action !== 'validate') return { status: response.status, data: {} };
      return { status: response.status, data: object(await response.json()) };
    };
    return connectTwitch(options, request, upgrade);
  },
};

/** Provider credentials remain on the server. Only short-lived connection data crosses this boundary. */
export function connectDirect(
  source: Platform,
  options: DirectConnection,
  rpc: BroadcastRpc,
  upgrade: SocketUpgrade = browserSocket
): void | Promise<void> {
  return receivers[source](options, rpc, upgrade);
}
