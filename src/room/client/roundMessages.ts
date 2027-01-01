import type { RoomServerMessage, ScheduledRound } from '../../sharedRoomProtocol';
import type { MessageContext } from './state';
import { acceptsRound, acceptsSnapshot, mergeRoundPlayback } from './state';

type Message = Extract<
  RoomServerMessage,
  {
    type:
      | 'round.scheduled'
      | 'round.started'
      | 'round.sync-request'
      | 'round.catchup'
      | 'round.catchup-failed'
      | 'round.playback-control'
      | 'round.result'
      | 'round.cancelled';
  }
>;

export function handleRoundMessages(context: MessageContext, message: Message): void {
  const { state } = context;
  switch (message.type) {
    case 'round.scheduled':
      {
        const round = mergeRoundPlayback(state, message.round);
        if (acceptsRound(state, round)) {
          if (state.snapshot) state.snapshot = { ...state.snapshot, scheduledRound: round };
          context.emit({ type: 'scheduled', requestId: message.requestId, round });
          state.pendingSchedules.get(message.requestId)?.resolve(round);
        } else {
          state.pendingSchedules.get(message.requestId)?.reject(new Error('The scheduled round is no longer active'));
        }
      }
      state.pendingSchedules.delete(message.requestId);
      break;
    case 'round.started':
      {
        const round = mergeRoundPlayback(state, message.round);
        if (!acceptsRound(state, round)) return;
        if (state.snapshot) state.snapshot = { ...state.snapshot, scheduledRound: round };
        context.flushPendingResult();
        context.emit({ type: 'started', round });
      }
      break;
    case 'round.sync-request':
      context.emit({
        type: 'sync-request',
        requestId: message.requestId,
        roundId: message.roundId,
        participantId: message.participantId,
      });
      break;
    case 'round.catchup':
      context.emit({
        type: 'catchup',
        requestId: message.requestId,
        round: message.round,
        physicsTick: message.physicsTick,
        sampledAt: message.sampledAt,
        playback: message.playback,
        playbackSequence: message.playbackSequence,
      });
      break;
    case 'round.catchup-failed':
      context.emit({
        type: 'catchup-failed',
        requestId: message.requestId,
        roundId: message.roundId,
        reason: message.reason,
      });
      break;
    case 'round.playback-control':
      {
        const snapshot = state.snapshot;
        const current = snapshot?.scheduledRound;
        if (!snapshot || !current || current.roundId !== message.roundId) return;
        if (current.status === 'finished' || current.status === 'cancelled') return;
        if (message.controlSequence <= current.playbackSequence) return;
        const round: ScheduledRound = {
          ...current,
          playback: message.playback,
          playbackEffectiveAt: message.effectiveAt,
          playbackSequence: message.controlSequence,
        };
        state.snapshot = { ...snapshot, scheduledRound: round };
        context.emit({
          type: 'playback-control',
          roundId: message.roundId,
          controlSequence: message.controlSequence,
          effectiveAt: message.effectiveAt,
          playback: message.playback,
        });
      }
      break;
    case 'round.result':
      if (!acceptsSnapshot(state, context.roomCode, message.snapshot)) return;
      state.snapshot = message.snapshot;
      context.flushPendingResult();
      context.emit({ type: 'result', result: message.result, snapshot: message.snapshot });
      break;
    case 'round.cancelled':
      if (!acceptsSnapshot(state, context.roomCode, message.snapshot)) return;
      state.snapshot = message.snapshot;
      context.flushPendingResult();
      context.emit({ type: 'cancelled', roundId: message.roundId, reason: message.reason, snapshot: message.snapshot });
      break;
  }
}
