import {
  hasRoomSource,
  isRoomMode,
  type RoomClientMessage,
  type RoomMode,
  type RoomViewerEdit,
  roomMarbles,
  roomRoster,
  SHARED_ROOM_MAX_PARTICIPANTS,
} from '../../sharedRoomProtocol';
import type { PersistedRoomState } from './stateCodec';

const PREPARATION_TIMEOUT_MS = 120_000;
export type RosterCommand = Extract<RoomClientMessage, { type: 'host.roster' | 'host.prepare' | 'host.release' }>;

export type RosterEffect =
  | { type: 'save' }
  | { type: 'mode'; mode: RoomMode }
  | { type: 'remove'; participantId: string; order: number }
  | { type: 'reset'; broadcastOnly: boolean };

type Decision = RosterEffect | { type: 'ignore' } | { type: 'error'; code: string; message: string };

export function needsEntryBoundary(command: RosterCommand): boolean {
  return (
    command.type === 'host.prepare' ||
    (command.type === 'host.roster' &&
      (command.action === 'sharing' || command.action === 'standby' || typeof command.action === 'object'))
  );
}

function switchMode(state: PersistedRoomState, mode: RoomMode): RosterEffect {
  if (state.mode === mode) return { type: 'save' };
  if (!hasRoomSource(mode, 'sharing')) state.joinsOpen = false;
  else if (!hasRoomSource(state.mode, 'sharing')) state.joinsOpen = !state.qrPaused;
  state.mode = mode;
  return { type: 'mode', mode };
}

function editViewer(state: PersistedRoomState, edit: RoomViewerEdit): Decision {
  const { participantId, expected, marbles } = edit;
  const index = state.participants.findIndex((person) => person.participantId === participantId);
  const member = state.participants[index];
  if (!member?.source || member.marbles !== expected) {
    return {
      type: 'error',
      code: 'stale_viewer',
      message: 'This entry changed. Check the latest count and try again.',
    };
  }
  if (roomMarbles(state.participants) - expected + marbles > SHARED_ROOM_MAX_PARTICIPANTS) {
    return { type: 'error', code: 'room_full', message: 'Room participant limit reached' };
  }
  if (!marbles) {
    state.participants.splice(index, 1);
    return { type: 'remove', participantId, order: member.order };
  }
  // A manual edit must not replenish previously earned donation credit.
  state.participants[index] = {
    ...member,
    donationCredit: member.donationCredit ?? member.marbles - Number(member.chatJoined),
    marbles,
  };
  return { type: 'save' };
}

function resetRoster(state: PersistedRoomState, broadcastOnly: boolean, expectedRevision?: number): Decision {
  if (!hasRoomSource(state.mode, 'broadcast')) {
    return { type: 'error', code: 'broadcast_disabled', message: 'Broadcast mode is off.' };
  }
  // Older v6 hosts omit the revision. A current host may only reset the
  // roster visible at confirmation. Receipts and the order counter survive.
  if (expectedRevision !== undefined && expectedRevision !== state.revision) {
    return { type: 'error', code: 'stale_roster', message: 'The roster changed. Check it before resetting.' };
  }
  state.participants = broadcastOnly ? state.participants.filter((member) => !member.source) : [];
  return { type: 'reset', broadcastOnly };
}

// Mutate only the command's draft. The caller persists successful decisions
// before changing connections, clearing profile images or publishing a roster.
export function applyRosterCommand(state: PersistedRoomState, command: RosterCommand, now: number): Decision {
  if (state.mode === 'standby' && !(command.type === 'host.roster' && isRoomMode(command.action))) {
    return { type: 'error', code: 'room_inactive', message: 'The room is on standby.' };
  }
  if (command.type === 'host.release') {
    if (command.requestId !== state.preparation?.id) return { type: 'ignore' };
    state.preparation = undefined;
    return { type: 'save' };
  }
  const status = state.scheduledRound?.status;
  if (state.preparation || status === 'scheduled' || status === 'running') {
    return { type: 'error', code: 'round_active', message: 'A round is already active' };
  }
  if (command.type === 'host.prepare') {
    state.preparation = {
      id: command.requestId,
      expiresAt: now + PREPARATION_TIMEOUT_MS,
      roster: roomRoster(state.participants),
    };
    if (status === 'cancelled') state.scheduledRound = undefined;
    return { type: 'save' };
  }
  const { action } = command;
  if (isRoomMode(action)) return switchMode(state, action);
  if (typeof action === 'object') return editViewer(state, action);
  if (action === 'clear-all' || action === 'clear-broadcast')
    return resetRoster(state, action === 'clear-broadcast', command.expectedRevision);
  if (action === 'next' || action === 'pause') {
    state.roundEntryPolicy = action;
    return { type: 'save' };
  }
  if (!hasRoomSource(state.mode, 'sharing'))
    return { type: 'error', code: 'sharing_disabled', message: 'Sharing is turned off.' };
  state.joinsOpen = action === 'open-qr';
  state.qrPaused = !state.joinsOpen;
  return { type: 'save' };
}
