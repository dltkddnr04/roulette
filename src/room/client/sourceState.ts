import type { SharedRoomConnectionStatus } from '../../sharedRoomClient';
import {
  hasRoomSource,
  type RoomMode,
  type RoomParticipant,
  type RoomSource,
  type ScheduledRound,
} from '../../sharedRoomProtocol';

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

/** The editor, shuffle, launch and roster tools share one admission policy. */
export function participantControls(input: {
  creating: boolean;
  pendingMode: RoomMode | null;
  preparing: boolean;
  round?: ScheduledRound['status'];
  hosting: boolean;
  connected: boolean;
  hasRoster: boolean;
  localReady: boolean;
}) {
  const locked =
    input.creating ||
    input.pendingMode !== null ||
    input.preparing ||
    input.round === 'scheduled' ||
    input.round === 'running';
  const hostUnavailable = !input.connected || !input.hasRoster;
  return {
    locked,
    rosterLocked: locked || !input.connected,
    editor: {
      readOnly: input.creating || input.hosting,
      shuffleDisabled: locked || (input.hosting && hostUnavailable),
      startDisabled: locked || (input.hosting ? hostUnavailable : !input.localReady),
    },
  };
}

/** Joined timestamps and photos don't affect the world. Compare the
 * ordered identities directly, before building any formatted input names. */
export function sameGameRoster(
  previous: readonly RoomParticipant[] | null,
  current: readonly RoomParticipant[]
): boolean {
  if (previous === current) return true;
  if (!previous || previous.length !== current.length) return false;
  return current.every((member, index) => {
    const old = previous[index];
    return (
      member === old ||
      (member.participantId === old.participantId &&
        member.order === old.order &&
        member.displayName === old.displayName &&
        (member.marbles ?? 1) === (old.marbles ?? 1))
    );
  });
}
