import { useEffect, useRef } from 'react';
import type { Roulette } from '../roulette';
import type { SharedRoomClient } from '../sharedRoomClient';
import type { ScheduledRound } from '../sharedRoomProtocol';
import type { HostRound } from './hostRound';
import { useStableEvent } from './useStableEvent';

type Inputs = {
  roulette: Roulette;
  sharedClient: SharedRoomClient | null;
  sharedRound: ScheduledRound | null;
  hostRound: HostRound;
  guestResultRef: { current: { roundId: string; winners: string[] } | null };
  setSettingsHidden: (hidden: boolean) => void;
  restoreLocalNamesIfSafe: () => boolean;
  showToast: (message: string) => void;
  refreshFairness: () => Promise<void>;
};

export function useRouletteEvents({
  roulette,
  sharedClient,
  sharedRound,
  hostRound,
  guestResultRef,
  setSettingsHidden,
  restoreLocalNamesIfSafe,
  showToast,
  refreshFairness,
}: Inputs) {
  const settingsTimer = useRef<number | null>(null);
  const onFairness = useStableEvent(() => {
    void refreshFairness();
  });
  const onGoal = useStableEvent((event: Event) => {
    const round = sharedRound;
    const winners = (event as CustomEvent<{ winners?: unknown }>).detail?.winners;
    if (
      sharedClient?.role === 'guest' &&
      round &&
      Array.isArray(winners) &&
      winners.every((winner): winner is string => typeof winner === 'string')
    ) {
      guestResultRef.current = { roundId: round.roundId, winners: winners.slice() };
    }
    if (sharedClient?.role === 'host' && round && hostRound.isActive(sharedClient, round.roundId)) {
      if (Array.isArray(winners) && winners.every((winner): winner is string => typeof winner === 'string')) {
        sharedClient.reportResult(round.roundId, winners);
      }
    }
    if (settingsTimer.current !== null) window.clearTimeout(settingsTimer.current);
    settingsTimer.current = window.setTimeout(() => {
      settingsTimer.current = null;
      setSettingsHidden(false);
    }, 3000);
    void refreshFairness();
  });
  const onMessage = useStableEvent((event: Event) => {
    const message = (event as CustomEvent<string>).detail;
    if (typeof message === 'string') showToast(message);
    if (roulette.roundState === 'ready') {
      restoreLocalNamesIfSafe();
      setSettingsHidden(false);
    }
  });
  const onStartCancelled = useStableEvent(() => {
    if (roulette.roundState !== 'running') {
      restoreLocalNamesIfSafe();
      setSettingsHidden(false);
    }
  });
  useEffect(() => {
    roulette.addEventListener('goal', onGoal);
    roulette.addEventListener('message', onMessage);
    roulette.addEventListener('startcancelled', onStartCancelled);
    roulette.addEventListener('fairness', onFairness);
    return () => {
      roulette.removeEventListener('goal', onGoal);
      roulette.removeEventListener('message', onMessage);
      roulette.removeEventListener('startcancelled', onStartCancelled);
      roulette.removeEventListener('fairness', onFairness);
    };
  }, [roulette, onGoal, onMessage, onStartCancelled, onFairness]);

  useEffect(
    () => () => {
      if (settingsTimer.current !== null) window.clearTimeout(settingsTimer.current);
    },
    []
  );
}
