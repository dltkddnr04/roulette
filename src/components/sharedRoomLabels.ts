import { translate } from '../localization';
import type { SharedRoomConnectionStatus } from '../sharedRoomClient';

export function connectionLabel(status: SharedRoomConnectionStatus): string {
  switch (status) {
    case 'connected':
      return translate('Connected');
    case 'connecting':
      return translate('Connecting…');
    case 'reconnecting':
      return translate('Reconnecting…');
    case 'error':
      return translate('Connection error');
    case 'closed':
      return translate('Closed');
    default:
      return translate('Not connected');
  }
}
