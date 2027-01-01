import type { Dispatch, SetStateAction } from 'react';
import { useEffect, useRef, useState } from 'react';
import type { Roulette } from '../roulette';
import type { SharedRoomClient, SharedRoomClientEvent } from '../sharedRoomClient';
import type { ScheduledRound } from '../sharedRoomProtocol';
import type { HostRound } from './hostRound';
import { useStableEvent } from './useStableEvent';

type Inputs = {
  roulette: Roulette;
  ready: boolean;
  sharedClient: SharedRoomClient | null;
  sharedRound: ScheduledRound | null;
  hostRound: HostRound;
  setSharedRound: Dispatch<SetStateAction<ScheduledRound | null>>;
  setSharedError: Dispatch<SetStateAction<string | null>>;
};

type PlaybackEvent = Extract<SharedRoomClientEvent, { type: 'started' | 'playback-control' | 'sync-request' }>;

export function useSharedPlayback({
  roulette,
  ready,
  sharedClient,
  sharedRound,
  hostRound,
  setSharedRound,
  setSharedError,
}: Inputs) {
  const guestPreparedRoundRef = useRef<string | null>(null);
  const guestStartedRoundRef = useRef<string | null>(null);
  const sharedPlaybackRoundRef = useRef<string | null>(null);
  const sharedPlaybackSequenceRef = useRef(-1);
  const [guestPlaybackRoundId, setGuestPlaybackRoundId] = useState<string | null>(null);

  const handlePlaybackEvent = useStableEvent(
    (detail: PlaybackEvent, sharedClient: SharedRoomClient, catchUpRunningRoundId: string | null) => {
      switch (detail.type) {
        case 'started':
          setSharedRound(detail.round);
          if (sharedClient.getLocalStartTime(detail.round.startAt) <= Date.now()) {
            // A background tab can throttle the final rAF used by scheduleAt.
            // The DO's started message is the authoritative due-time signal;
            // apply the same state here without cancelling the original timer.
            if (detail.round.playbackEffectiveAt <= sharedClient.getEstimatedServerTime()) {
              sharedPlaybackRoundRef.current = detail.round.roundId;
              sharedPlaybackSequenceRef.current = detail.round.playbackSequence;
              roulette.applySharedPlaybackState(detail.round.playback);
            }
            if (sharedClient.role === 'host') {
              hostRound.activate(sharedClient, detail.round);
            } else if (
              sharedClient.role === 'guest' &&
              guestPreparedRoundRef.current === detail.round.roundId &&
              guestStartedRoundRef.current !== detail.round.roundId
            ) {
              guestStartedRoundRef.current = detail.round.roundId;
              setGuestPlaybackRoundId(detail.round.roundId);
              void Promise.resolve(roulette.start()).catch((error) => {
                if (guestStartedRoundRef.current !== detail.round.roundId) return;
                guestStartedRoundRef.current = null;
                setGuestPlaybackRoundId((current) => (current === detail.round.roundId ? null : current));
                setSharedError(error instanceof Error ? error.message : 'Shared round could not start');
              });
            }
          }
          break;
        case 'playback-control':
          setSharedRound((current) => {
            if (!current || current.roundId !== detail.roundId || detail.controlSequence <= current.playbackSequence) {
              return current;
            }
            return {
              ...current,
              playback: detail.playback,
              playbackEffectiveAt: detail.effectiveAt,
              playbackSequence: detail.controlSequence,
            };
          });
          if (
            sharedClient.getLocalStartTime(detail.effectiveAt) <= Date.now() &&
            !(sharedClient.role === 'guest' && catchUpRunningRoundId === detail.roundId)
          ) {
            sharedPlaybackRoundRef.current = detail.roundId;
            sharedPlaybackSequenceRef.current = detail.controlSequence;
            roulette.applySharedPlaybackState(detail.playback);
          }
          break;
        case 'sync-request':
          if (sharedClient.role === 'host') {
            const appliedSequence =
              sharedPlaybackRoundRef.current === detail.roundId ? Math.max(0, sharedPlaybackSequenceRef.current) : 0;
            sharedClient.respondToPhysicsTickSync(
              detail.requestId,
              detail.roundId,
              roulette.getPhysicsTick(),
              sharedClient.getEstimatedServerTime(),
              roulette.getPlaybackState(),
              appliedSequence
            );
          }
          break;
      }
    }
  );

  // Shared playback controls are scheduled in the room's server clock domain.
  // The initial state is applied at startAt; later controls use their own
  // future effectiveAt and are ignored once an older sequence has been seen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only playback identity/deadline fields trigger this timer; unrelated snapshot fields must not reset its effective time.
  useEffect(() => {
    const round = sharedRound;
    const canApplyFinishedGuestRound =
      sharedClient?.role === 'guest' && round?.status === 'finished' && guestStartedRoundRef.current === round.roundId;
    if (
      !ready ||
      !sharedClient ||
      !round ||
      (round.status !== 'scheduled' && round.status !== 'running' && !canApplyFinishedGuestRound)
    )
      return;
    if (sharedClient.role === 'guest' && guestStartedRoundRef.current !== round.roundId && round.status === 'running') {
      return;
    }
    if (sharedPlaybackRoundRef.current !== round.roundId) {
      sharedPlaybackRoundRef.current = round.roundId;
      sharedPlaybackSequenceRef.current = -1;
    }
    if (round.playbackSequence <= sharedPlaybackSequenceRef.current) return;

    const cancel = sharedClient.scheduleAt(round.playbackEffectiveAt, () => {
      if (sharedPlaybackRoundRef.current !== round.roundId) return;
      if (round.playbackSequence <= sharedPlaybackSequenceRef.current) return;
      roulette.applySharedPlaybackState(round.playback);
      sharedPlaybackSequenceRef.current = round.playbackSequence;
    });
    return cancel;
  }, [
    ready,
    roulette,
    sharedClient,
    sharedRound?.roundId,
    sharedRound?.playbackEffectiveAt,
    sharedRound?.playbackSequence,
    guestPlaybackRoundId,
  ]);

  // The activation timer belongs to a round identity and deadline. Do not
  // re-run it when the DO reports scheduled -> running; that update can arrive
  // before the local deadline and must never cancel the local playback.
  // biome-ignore lint/correctness/useExhaustiveDependencies: This timer intentionally keys only on immutable round identity/deadline; status transitions must not cancel it.
  useEffect(() => {
    const round = sharedRound;
    if (!ready || !sharedClient || !round || round.status !== 'scheduled') return;
    if (sharedClient.role === 'guest' && sharedClient.getLocalStartTime(round.startAt) < Date.now() - 1000) {
      setSharedError('Round in progress — the next round will sync.');
      return;
    }
    if (sharedClient.role === 'guest') {
      if (guestPreparedRoundRef.current !== round.roundId) {
        try {
          roulette.loadReplay(round.replay);
          guestPreparedRoundRef.current = round.roundId;
        } catch (error) {
          setSharedError(error instanceof Error ? error.message : 'Shared replay could not be loaded');
          return;
        }
      }
    }
    const cancel = sharedClient.scheduleAt(round.startAt, () => {
      if (sharedClient.role === 'host') {
        hostRound.activate(sharedClient, round);
      } else {
        if (guestStartedRoundRef.current === round.roundId) return;
        guestStartedRoundRef.current = round.roundId;
        setGuestPlaybackRoundId(round.roundId);
        void Promise.resolve(roulette.start()).catch((error) => {
          if (guestStartedRoundRef.current !== round.roundId) return;
          guestStartedRoundRef.current = null;
          setGuestPlaybackRoundId((current) => (current === round.roundId ? null : current));
          setSharedError(error instanceof Error ? error.message : 'Shared round could not start');
        });
      }
    });
    return cancel;
  }, [hostRound, ready, roulette, sharedClient, sharedRound?.roundId, sharedRound?.startAt]);

  return {
    guestPreparedRoundRef,
    guestStartedRoundRef,
    sharedPlaybackRoundRef,
    sharedPlaybackSequenceRef,
    guestPlaybackRoundId,
    setGuestPlaybackRoundId,
    handlePlaybackEvent,
  };
}
