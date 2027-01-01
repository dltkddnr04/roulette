import { isPlatform } from '../../broadcast/platforms';
import type { StoredMember } from '../../broadcast/server/enrollment';
import {
  type ReplayDescriptor,
  type RoomParticipant,
  type RoomRosterUpdate,
  type RoomRoundResult,
  type RoomSnapshot,
  roomMarbles,
  type ScheduledRound,
  SHARED_ROOM_PROTOCOL_VERSION,
} from '../../sharedRoomProtocol';
import type { PersistedRoomState, PersistedScheduledRound } from './stateCodec';

// The public representation is an allowlist. Never spread stored people or
// preparations into WebSocket messages: they carry private credentials.
function publicMember({ participantId, displayName, joinedAt, order, source, marbles }: StoredMember): RoomParticipant {
  const member = { participantId, displayName, joinedAt, order };
  if (!source) return member;
  return { ...member, source: isPlatform(source) ? source : 'legacy', marbles };
}

export function cloneReplay(replay: ReplayDescriptor): ReplayDescriptor {
  return {
    ...replay,
    participants: replay.participants.slice(),
    winnerRange: { ...replay.winnerRange },
  };
}

export function cloneRound(round: PersistedScheduledRound): ScheduledRound {
  return {
    roundId: round.roundId,
    sequence: round.sequence,
    replay: cloneReplay(round.replay),
    startAt: round.startAt,
    status: round.status,
    playback: { ...round.playback },
    playbackEffectiveAt: round.playbackEffectiveAt,
    playbackSequence: round.playbackSequence,
  };
}

export function cloneResult(result: RoomRoundResult): RoomRoundResult {
  return {
    roundId: result.roundId,
    winners: result.winners.slice(),
    reportedAt: result.reportedAt,
  };
}

export function roomSnapshot(state: PersistedRoomState): RoomSnapshot {
  return {
    protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
    roomCode: state.roomCode,
    revision: state.revision,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    expiresAt: state.expiresAt,
    status: state.status,
    mode: state.mode,
    joinsOpen: state.joinsOpen,
    roundEntryPolicy: state.roundEntryPolicy,
    ...(state.preparation && { preparation: { id: state.preparation.id } }),
    participants: state.participants.map(publicMember).sort((left, right) => left.order - right.order),
    ...(state.scheduledRound ? { scheduledRound: cloneRound(state.scheduledRound) } : {}),
    ...(state.lastResult ? { lastResult: cloneResult(state.lastResult) } : {}),
  };
}

export function rosterUpdate(state: PersistedRoomState, members: readonly StoredMember[]): RoomRosterUpdate {
  return {
    type: 'roster.update',
    roomCode: state.roomCode,
    revision: state.revision,
    updatedAt: state.updatedAt,
    expiresAt: state.expiresAt,
    people: state.participants.length,
    marbles: roomMarbles(state.participants),
    members: members.map(publicMember).sort((a, b) => a.order - b.order),
  };
}
