import type { ScheduledRound, SharedPlaybackState } from '../sharedRoomProtocol';
import { sameReplayIdentity } from './replayIdentity';

type Sample = {
  round: ScheduledRound;
  playback: SharedPlaybackState;
  playbackSequence: number;
};

const statusRank: Record<ScheduledRound['status'], number> = {
  scheduled: 0,
  running: 1,
  finished: 2,
  cancelled: 2,
};

/** Reconcile the sampled world with updates received while replay catch-up ran. */
export function reconcileCatchUp(sample: Sample, latest: ScheduledRound | null | undefined, serverTime: number) {
  const { round } = sample;
  if (
    !latest ||
    latest.status === 'cancelled' ||
    latest.roundId !== round.roundId ||
    !sameReplayIdentity(latest.replay, round.replay)
  )
    return null;

  const nextRound = {
    ...round,
    status: statusRank[latest.status] > statusRank[round.status] ? latest.status : round.status,
    ...(latest.playbackSequence > round.playbackSequence
      ? {
          playback: latest.playback,
          playbackEffectiveAt: latest.playbackEffectiveAt,
          playbackSequence: latest.playbackSequence,
        }
      : {}),
  };
  const useSample = nextRound.playbackSequence <= sample.playbackSequence || serverTime < nextRound.playbackEffectiveAt;
  return {
    round: nextRound,
    playback: useSample ? sample.playback : nextRound.playback,
    playbackSequence: useSample ? sample.playbackSequence : nextRound.playbackSequence,
  };
}
