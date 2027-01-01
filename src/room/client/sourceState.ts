import type { SharedRoomConnectionStatus } from '../../sharedRoomClient';
import { hasRoomSource, type RoomMode, type RoomSource } from '../../sharedRoomProtocol';

type SourceState = {
  source: RoomSource;
  mode?: RoomMode;
  pendingMode: RoomMode | null;
  restoredHost: boolean;
  connection: SharedRoomConnectionStatus;
  hasHost: boolean;
};

// A restored host has the saved roster but must explicitly restart provider
// sessions. Preserve its QR switch independently of the broadcast switch.
export function sourcePanel({ source, mode, pendingMode, restoredHost, connection, hasHost }: SourceState) {
  const sharing = source === 'sharing';
  const included = hasRoomSource(mode, source);
  const waiting = !sharing && restoredHost && included;
  const active = !waiting && included;
  const starting = !sharing && !active && hasRoomSource(pendingMode ?? undefined, 'broadcast');
  const unavailable = hasHost && (!mode || connection !== 'connected');
  return {
    sharing,
    waiting,
    active,
    starting,
    unavailable,
    checked: !waiting && hasRoomSource(pendingMode ?? mode, source),
    showIntegrations: !sharing && (starting || (active && (!unavailable || connection === 'reconnecting'))),
  };
}

/** The caller handles room creation and final closure. A parked host keeps
 * its authorized connections without admitting entries from either source. */
export function modeAfterToggle(mode: RoomMode, source: RoomSource, enabled: boolean): RoomMode {
  if (hasRoomSource(mode, source) === enabled) return mode;
  if (enabled) return mode === 'standby' ? source : 'both';
  if (mode !== 'both') return 'standby';
  return source === 'sharing' ? 'broadcast' : 'sharing';
}
