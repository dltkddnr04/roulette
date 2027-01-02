import {
  type RoomClientMessage,
  type RoomHostPlaybackControlMessage,
  type RoomHostResultMessage,
  type RoomHostScheduleMessage,
  type RoomRoundResult,
  type ScheduledRound,
  SHARED_ROOM_CONTROL_LEAD_MS,
  SHARED_ROOM_START_LEAD_MS,
  validateSharedPlaybackState,
} from '../../sharedRoomProtocol';
import type { PersistedRoomState, PersistedScheduledRound } from './stateCodec';

export type RoundCommand = Extract<
  RoomClientMessage,
  { type: 'host.schedule' | 'host.cancel' | 'host.result' | 'host.playback-control' }
>;
export type RoundChange =
  | { type: 'scheduled'; requestId: string; round: ScheduledRound }
  | { type: 'started'; round: ScheduledRound }
  | { type: 'playback'; round: ScheduledRound }
  | { type: 'finished'; result: RoomRoundResult }
  | { type: 'cancelled'; roundId: string; reason: 'host_cancelled' | 'host_unavailable' };

type RoundDecision =
  | RoundChange
  | { type: 'error'; code: string; message: string }
  | { type: 'resync' }
  | { type: 'ignore' };

function schedule(
  state: PersistedRoomState,
  command: RoomHostScheduleMessage,
  now: number,
  makeSuffix: () => string
): RoundDecision {
  if (state.status !== 'open' || state.mode === 'standby')
    return { type: 'error', code: 'room_closed', message: 'Room is closed' };
  const current = state.scheduledRound?.status;
  if (current === 'scheduled' || current === 'running')
    return { type: 'error', code: 'round_active', message: 'A round is already active' };
  const preparation = state.preparation;
  if (command.preparationId !== preparation?.id || (preparation && preparation.expiresAt <= now)) {
    return { type: 'error', code: 'preparation_expired', message: 'The shared round could not be prepared' };
  }
  // The decoder already validated and detached these arrays. Only compare
  // the frozen roster here: joins after preparation belong to the next race.
  const { replay, playback } = command;
  const frozen = preparation?.roster;
  if (
    frozen &&
    (frozen.length !== replay.participants.length || frozen.some((name, index) => name !== replay.participants[index]))
  ) {
    return { type: 'error', code: 'roster_mismatch', message: 'The shared round could not be prepared' };
  }
  const sequence = state.nextSequence + 1;
  const startAt = now + SHARED_ROOM_START_LEAD_MS;
  const round: PersistedScheduledRound = {
    roundId: `r-${sequence}-${makeSuffix()}`,
    sequence,
    replay,
    startAt,
    status: 'scheduled',
    playback,
    playbackEffectiveAt: startAt,
    playbackSequence: 0,
  };
  state.nextSequence = sequence;
  state.preparation = undefined;
  state.scheduledRound = round;
  state.hostDisconnectCheckAt = undefined;
  // Preserve the scheduled acknowledgement while committing an immediate
  // start in the same draft. Older persisted schedules still use the alarm.
  const acknowledgement = { ...round };
  if (startAt <= now) round.status = 'running';
  return { type: 'scheduled', requestId: command.requestId, round: acknowledgement };
}

function control(round: PersistedScheduledRound, command: RoomHostPlaybackControlMessage, now: number): RoundDecision {
  if (round.status !== 'scheduled' && round.status !== 'running')
    return { type: 'error', code: 'round_not_active', message: 'Round is not active' };
  const playback = validateSharedPlaybackState({ ...round.playback, ...command.playback });
  if (!playback) return { type: 'error', code: 'invalid_playback', message: 'Playback state is invalid' };
  if (playback.speed === round.playback.speed && playback.fastForward === round.playback.fastForward)
    return { type: 'ignore' };
  round.playback = playback;
  round.playbackEffectiveAt = Math.max(now + SHARED_ROOM_CONTROL_LEAD_MS, round.startAt);
  round.playbackSequence++;
  return { type: 'playback', round };
}

function finish(
  state: PersistedRoomState,
  round: PersistedScheduledRound,
  command: RoomHostResultMessage,
  now: number
): RoundDecision {
  if (round.status === 'finished' && state.lastResult?.roundId === round.roundId) return { type: 'resync' };
  if (round.status !== 'running') return { type: 'error', code: 'round_not_running', message: 'Round is not running' };
  const result = { roundId: round.roundId, winners: command.winners, reportedAt: now };
  round.status = 'finished';
  state.lastResult = result;
  state.hostDisconnectCheckAt = undefined;
  return { type: 'finished', result };
}

function cancel(
  state: PersistedRoomState,
  round: PersistedScheduledRound,
  reason: 'host_cancelled' | 'host_unavailable'
): RoundChange {
  round.status = 'cancelled';
  state.hostDisconnectCheckAt = undefined;
  return { type: 'cancelled', roundId: round.roundId, reason };
}

export function applyRoundCommand(
  state: PersistedRoomState,
  command: RoundCommand,
  now: number,
  makeSuffix: () => string
): RoundDecision {
  if (command.type === 'host.schedule') return schedule(state, command, now, makeSuffix);
  const round = state.scheduledRound;
  if (!round || round.roundId !== command.roundId)
    return { type: 'error', code: 'round_not_found', message: 'Round was not found' };
  switch (command.type) {
    case 'host.playback-control':
      return control(round, command, now);
    case 'host.result':
      return finish(state, round, command, now);
    case 'host.cancel':
      if (round.status === 'cancelled') return { type: 'resync' };
      if (round.status === 'finished')
        return { type: 'error', code: 'round_not_active', message: 'Round is already finished' };
      return cancel(state, round, 'host_cancelled');
  }
}

/** A delayed alarm and a late join use the same transition. A disconnected
 * host can regain ownership only before the grace period or the start. */
export function advanceScheduledRound(
  state: PersistedRoomState,
  now: number,
  hostConnected: boolean
): RoundChange | null {
  const round = state.scheduledRound;
  if (!round || round.status !== 'scheduled') return null;
  const missedGrace = state.hostDisconnectCheckAt !== undefined && state.hostDisconnectCheckAt <= now;
  if (!hostConnected && (missedGrace || now >= round.startAt)) return cancel(state, round, 'host_unavailable');
  if (now < round.startAt) return null;
  round.status = 'running';
  state.hostDisconnectCheckAt = undefined;
  return { type: 'started', round };
}
