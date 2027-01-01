import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useCallback, useEffect, useRef } from 'react';
import type { SharedRoomGuestSessionState } from '../components/SharedRoomPanel';
import type { Roulette } from '../roulette';
import type { SharedRoomClient, SharedRoomClientEvent } from '../sharedRoomClient';
import type { ScheduledRound } from '../sharedRoomProtocol';
import { reconcileCatchUp } from './reconcileCatchUp';
import { sameReplayIdentity } from './replayIdentity';

type Inputs = {
  roulette: Roulette;
  ready: boolean;
  sharedClient: SharedRoomClient | null;
  guestPreparedRoundRef: RefObject<string | null>;
  guestStartedRoundRef: RefObject<string | null>;
  guestResultRef: RefObject<{ roundId: string; winners: string[] } | null>;
  sharedPlaybackRoundRef: RefObject<string | null>;
  sharedPlaybackSequenceRef: RefObject<number>;
  setGuestSessionState: Dispatch<SetStateAction<SharedRoomGuestSessionState>>;
  setSharedError: Dispatch<SetStateAction<string | null>>;
  setSharedRound: Dispatch<SetStateAction<ScheduledRound | null>>;
  setGuestPlaybackRoundId: Dispatch<SetStateAction<string | null>>;
  showToast: (message: string) => void;
};

export function useGuestCatchUp({
  roulette,
  ready,
  sharedClient,
  guestPreparedRoundRef,
  guestStartedRoundRef,
  guestResultRef,
  sharedPlaybackRoundRef,
  sharedPlaybackSequenceRef,
  setGuestSessionState,
  setSharedError,
  setSharedRound,
  setGuestPlaybackRoundId,
  showToast,
}: Inputs) {
  const guestRetryTimer = useRef<number | null>(null);
  const guestCatchUpRef = useRef<{
    roundId: string;
    requestId: string;
    attempt: number;
    state: 'requested' | 'running' | 'started' | 'failed';
  } | null>(null);
  const clearGuestCatchUp = useCallback(() => {
    if (guestRetryTimer.current !== null) window.clearTimeout(guestRetryTimer.current);
    guestRetryTimer.current = null;
    guestCatchUpRef.current = null;
    roulette.cancelSharedReplayCatchUp();
  }, [roulette]);

  useEffect(() => (sharedClient?.role === 'guest' ? clearGuestCatchUp : undefined), [clearGuestCatchUp, sharedClient]);

  const requestLateJoinCatchUp = useCallback(
    (round: ScheduledRound | undefined, attempt = 1) => {
      if (
        !ready ||
        sharedClient?.role !== 'guest' ||
        sharedClient.status !== 'connected' ||
        !round ||
        round.status !== 'running' ||
        guestStartedRoundRef.current === round.roundId ||
        guestPreparedRoundRef.current === round.roundId
      ) {
        return;
      }
      if (guestCatchUpRef.current?.roundId === round.roundId && attempt === 1) return;
      clearGuestCatchUp();

      const requestId = sharedClient.requestPhysicsTickSync(round.roundId);
      guestCatchUpRef.current = {
        attempt,
        roundId: round.roundId,
        requestId: requestId ?? '',
        state: requestId ? 'requested' : 'failed',
      };
      if (requestId) {
        setGuestSessionState('catching-up');
        setSharedError(null);
      }
    },
    [
      clearGuestCatchUp,
      ready,
      sharedClient,
      guestPreparedRoundRef,
      guestStartedRoundRef,
      setGuestSessionState,
      setSharedError,
    ]
  );

  const handleCatchUp = useCallback(
    (detail: Extract<SharedRoomClientEvent, { type: 'catchup' }>) => {
      if (sharedClient?.role !== 'guest') return;
      const pending = guestCatchUpRef.current;
      const currentRound = sharedClient.currentSnapshot?.scheduledRound;
      if (
        !pending ||
        pending.state !== 'requested' ||
        pending.requestId !== detail.requestId ||
        pending.roundId !== detail.round.roundId ||
        guestStartedRoundRef.current === detail.round.roundId ||
        sharedClient.currentSnapshot?.status !== 'open' ||
        currentRound?.roundId !== detail.round.roundId ||
        currentRound.status === 'cancelled' ||
        !sameReplayIdentity(currentRound.replay, detail.round.replay)
      ) {
        return;
      }

      pending.state = 'running';
      setGuestSessionState('catching-up');
      void roulette
        .startSharedReplayCatchUp(detail.round.replay, detail.physicsTick, detail.playback, () =>
          Math.max(0, sharedClient.getEstimatedServerTime() - detail.sampledAt)
        )
        .then(() => {
          if (guestCatchUpRef.current !== pending) return;
          const reconciled = reconcileCatchUp(
            detail,
            sharedClient.currentSnapshot?.scheduledRound,
            sharedClient.getEstimatedServerTime()
          );
          if (!reconciled) {
            pending.state = 'failed';
            setGuestSessionState('joined');
            setSharedError(null);
            return;
          }
          const {
            round: roundToApply,
            playback: playbackToApply,
            playbackSequence: playbackSequenceToApply,
          } = reconciled;
          roulette.applySharedPlaybackState(playbackToApply);
          sharedPlaybackRoundRef.current = detail.round.roundId;
          sharedPlaybackSequenceRef.current = playbackSequenceToApply;
          guestStartedRoundRef.current = detail.round.roundId;
          pending.state = 'started';
          const localResult = guestResultRef.current;
          const hostResult = sharedClient.currentSnapshot?.lastResult;
          if (
            localResult?.roundId === detail.round.roundId &&
            hostResult?.roundId === detail.round.roundId &&
            (localResult.winners.length !== hostResult.winners.length ||
              localResult.winners.some((winner, index) => winner !== hostResult.winners[index]))
          ) {
            showToast('Playback diverged; the host result is authoritative.');
          }
          setSharedRound(roundToApply);
          setGuestPlaybackRoundId(detail.round.roundId);
          setGuestSessionState('joined');
          setSharedError(null);
        })
        .catch(() => {
          if (guestCatchUpRef.current !== pending) return;
          pending.state = 'failed';
          setGuestPlaybackRoundId((current) => (current === detail.round.roundId ? null : current));
          setGuestSessionState('joined');
          setSharedError(null);
        });
    },
    [
      sharedClient,
      roulette,
      guestStartedRoundRef,
      guestResultRef,
      sharedPlaybackRoundRef,
      sharedPlaybackSequenceRef,
      setGuestSessionState,
      setSharedError,
      setSharedRound,
      setGuestPlaybackRoundId,
      showToast,
    ]
  );

  const handleCatchUpFailed = useCallback(
    (detail: Extract<SharedRoomClientEvent, { type: 'catchup-failed' }>) => {
      if (sharedClient?.role !== 'guest') return;
      const pending = guestCatchUpRef.current;
      if (
        pending?.requestId !== detail.requestId ||
        pending.roundId !== detail.roundId ||
        (pending.state !== 'requested' && pending.state !== 'running')
      ) {
        return;
      }
      pending.state = 'failed';
      if ((detail.reason === 'host_unavailable' || detail.reason === 'timeout') && pending.attempt < 3) {
        guestRetryTimer.current = window.setTimeout(() => {
          if (guestCatchUpRef.current !== pending) return;
          const round = sharedClient.currentSnapshot?.scheduledRound;
          if (round?.roundId === pending.roundId) requestLateJoinCatchUp(round, pending.attempt + 1);
        }, 1000 * pending.attempt);
      }
      setGuestSessionState('joined');
      setSharedError(null);
    },
    [sharedClient, requestLateJoinCatchUp, setGuestSessionState, setSharedError]
  );

  return { clearGuestCatchUp, requestLateJoinCatchUp, guestCatchUpRef, handleCatchUp, handleCatchUpFailed };
}
