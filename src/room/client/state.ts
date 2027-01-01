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

export function acceptsSnapshot(state: RoomClientState, roomCode: string, snapshot: RoomSnapshot): boolean {
  return snapshot.roomCode === roomCode && (!state.snapshot || snapshot.revision >= state.snapshot.revision);
}

export function acceptsRound(state: RoomClientState, round: ScheduledRound): boolean {
  const current = state.snapshot?.scheduledRound;
  if (!current) return true;
  if (round.sequence !== current.sequence) return round.sequence > current.sequence;
  if (round.roundId !== current.roundId) return false;
  const rank: Record<ScheduledRound['status'], number> = { scheduled: 0, running: 1, finished: 2, cancelled: 2 };
  return rank[round.status] >= rank[current.status];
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
