import type { SharedRoomClientEvent, SharedRoomRole } from '../../sharedRoomClient';
import type { RoomClientMessage, RoomSnapshot, ScheduledRound } from '../../sharedRoomProtocol';

export type PendingSchedule = {
  resolve: (round: ScheduledRound) => void;
  reject: (error: Error) => void;
};

export type RoomClientState = {
  participantId: string | null;
  resumeToken: string | null;
  displayName: string | null;
  watchingAvatars: boolean;
  socket: WebSocket | null;
  disposed: boolean;
  sawSnapshot: boolean;
  snapshot: RoomSnapshot | null;
  retiredSequence: number;
  rosterTimer: number | null;
  reconnectTimer: number | null;
  pendingSchedules: Map<string, PendingSchedule>;
  pendingPreparation: {
    id: string;
    resolve: (value: RoomSnapshot) => void;
    reject: (error: Error) => void;
  } | null;
  pendingResult: { roundId: string; winners: string[]; sentTo: WebSocket | null } | null;
  offsetSamples: { roundTrip: number; offset: number }[];
  serverClockOffsetMs: number;
};

export function createRoomClientState(): RoomClientState {
  return {
    participantId: null,
    resumeToken: null,
    displayName: null,
    watchingAvatars: false,
    socket: null,
    disposed: false,
    sawSnapshot: false,
    snapshot: null,
    retiredSequence: 0,
    rosterTimer: null,
    reconnectTimer: null,
    pendingSchedules: new Map(),
    pendingPreparation: null,
    pendingResult: null,
    offsetSamples: [],
    serverClockOffsetMs: 0,
  };
}

export type MessageContext = {
  state: RoomClientState;
  role: SharedRoomRole;
  roomCode: string;
  hostToken: string | null;
  emit: (event: SharedRoomClientEvent) => void;
  send: (message: RoomClientMessage) => void;
  setConnected: () => void;
  flushPendingResult: () => void;
  cancelRosterTimer: () => void;
};

/** Round messages carry their own sequence but no roster revision. A full
 * snapshot can be new to the roster and already behind the local playback.
 * Never let it resurrect a retired round or reverse a terminal decision. */
export function adoptSnapshot(state: RoomClientState, roomCode: string, snapshot: RoomSnapshot): RoomSnapshot | null {
  const old = state.snapshot;
  if (snapshot.roomCode !== roomCode || (old && snapshot.revision < old.revision)) return null;
  const round = snapshot.scheduledRound;
  if (round) {
    // On a fresh connection a newer server snapshot owns the round ID,
    // even if a restored room reused a sequence. This must discard the
    // previous socket's pending result before it can be sent again.
    const replacedOnReconnect =
      !state.sawSnapshot &&
      old?.scheduledRound &&
      snapshot.revision > old.revision &&
      old.scheduledRound.roundId !== round.roundId;
    if (!replacedOnReconnect && !acceptsRound(state, round)) return null;
    if (replacedOnReconnect) state.retiredSequence = 0;
    const merged = mergeRoundPlayback(state, round);
    if (merged !== round) snapshot = { ...snapshot, scheduledRound: merged };
  } else if (old?.scheduledRound) {
    if (old.revision === snapshot.revision) return null;
    // Preparing after a cancelled race removes it from the snapshot.
    state.retiredSequence = old.scheduledRound.sequence;
  }
  state.snapshot = snapshot;
  return snapshot;
}

export function acceptsRound(state: RoomClientState, round: ScheduledRound): boolean {
  const current = state.snapshot?.scheduledRound;
  if (!current) return round.sequence > state.retiredSequence;
  if (round.sequence !== current.sequence) return round.sequence > current.sequence;
  if (round.roundId !== current.roundId) return false;
  if (current.status === 'cancelled' || current.status === 'finished') return round.status === current.status;
  return current.status === 'scheduled' || round.status !== 'scheduled';
}

export function mergeRoundPlayback(state: RoomClientState, round: ScheduledRound): ScheduledRound {
  const current = state.snapshot?.scheduledRound;
  if (!current || current.roundId !== round.roundId || current.sequence !== round.sequence) return round;
  return current.playbackSequence > round.playbackSequence
    ? {
        ...round,
        playback: current.playback,
        playbackEffectiveAt: current.playbackEffectiveAt,
        playbackSequence: current.playbackSequence,
      }
    : round;
}

export function recordClockSample(
  state: RoomClientState,
  clientSentAt: number,
  serverTime: number,
  receivedAt: number
): void {
  const roundTrip = Math.max(0, receivedAt - clientSentAt);
  const offset = serverTime - (clientSentAt + roundTrip / 2);
  state.offsetSamples.push({ roundTrip, offset });
  if (state.offsetSamples.length > 5) state.offsetSamples.shift();
  // Prefer the most recent sample when latencies tie.
  state.serverClockOffsetMs = state.offsetSamples.reduce((best, next) =>
    next.roundTrip <= best.roundTrip ? next : best
  ).offset;
}

export function updateOwnDisplayName(state: RoomClientState, snapshot: RoomSnapshot): void {
  if (!state.participantId) return;
  state.displayName =
    snapshot.participants.find((p) => p.participantId === state.participantId)?.displayName ?? state.displayName;
}
