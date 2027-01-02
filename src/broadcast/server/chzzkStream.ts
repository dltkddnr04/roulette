import { connectChzzk as connect } from '../providers/chzzkStream';
import type { SocketUpgrade } from './socket';
import { upgradeSocket } from './socket';
import type { BroadcastConnection } from './types';
export function connectChzzk(
  options: BroadcastConnection,
  api: typeof import('./chzzk').chzzkSession,
  upgrade: SocketUpgrade = upgradeSocket
): void {
  connect(
    options,
    (action, data, signal) => api(action, { ...data, accessToken: options.accessToken }, signal),
    upgrade
  );
}
