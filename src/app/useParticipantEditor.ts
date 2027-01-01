import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ParticipantInputProps } from '../components/settings/ParticipantInput';
import { translate } from '../localization';
import { sameGameRoster } from '../room/client/sourceState';
import type { Roulette } from '../roulette';
import type { SharedRoomClient } from '../sharedRoomClient';
import { type RoomSnapshot, roomRoster } from '../sharedRoomProtocol';
import { getParticipantNames, normalizeParticipantNames, participantInputError } from '../utils/participants';
import { readLocalStorage, writeLocalStorage } from '../utils/storage';
import type { HostRound } from './hostRound';
import type { useGameSettings } from './useGameSettings';

const NAMES_STORAGE_KEY = 'mbr_names';

function initialNames(): string {
  const namesFromUrl = new URLSearchParams(window.location.search).get('names');
  const savedNames = readLocalStorage(NAMES_STORAGE_KEY);
  if (namesFromUrl) return namesFromUrl.replace(/,/g, '\n');
  return savedNames ?? translate('sampleNames');
}

type Inputs = {
  roulette: Roulette;
  ready: boolean;
  sharedClient: SharedRoomClient | null;
  guestMode: boolean;
  standby: boolean;
  hostRound: HostRound;
  applyWinnerSetting: ReturnType<typeof useGameSettings>['applyWinnerSetting'];
  refreshFairness: () => Promise<void>;
};

/** Only the local editor writes saved names. A shared roster leases the
 * visible game until the host parks the room or stops sharing. */
export function useParticipantEditor({
  roulette,
  ready,
  sharedClient,
  guestMode,
  standby,
  hostRound,
  applyWinnerSetting,
  refreshFairness,
}: Inputs) {
  const initializedRef = useRef(false);
  const [names, setNames] = useState(initialNames);
  const namesEdited = useRef(false);
  const participantNames = useMemo(() => getParticipantNames(names), [names]);
  const inputError = useMemo(() => participantInputError(participantNames), [participantNames]);
  const localNamesBeforeSharedRoom = useRef<string[] | null>(null);
  const appliedRoster = useRef<RoomSnapshot['participants'] | null>(null);
  const applySharedRoster = useCallback(
    (snapshot: RoomSnapshot, mode: 'sync' | 'start' | 'shuffle' = 'sync') => {
      if (!sharedClient || sharedClient.role !== 'host') return;
      // A finished round still owns its visible physics/effects. Apply the
      // latest room roster only while the local session is actually ready;
      // HostRound applies the pending roster immediately before the
      // next preparation.
      if (hostRound.preparing && mode !== 'start') return;
      if (roulette.roundState !== 'ready' && mode === 'sync') return;
      const previous = appliedRoster.current;
      appliedRoster.current = snapshot.participants;
      if (mode !== 'shuffle' && sameGameRoster(previous, snapshot.participants)) return;
      const participantNames = roomRoster(snapshot.participants);
      roulette.batchFairnessUpdates(() => {
        roulette.setMarbles(participantNames, mode === 'shuffle' ? 0 : undefined);
        if (participantNames.length > 0) applyWinnerSetting();
      });
    },
    [applyWinnerSetting, hostRound, roulette, sharedClient]
  );

  const restoreLocalNamesIfSafe = useCallback(
    (allowFinished = false, allowWhileHosting = false): boolean => {
      const restore = localNamesBeforeSharedRoom.current;
      const state = roulette.roundState;
      if (sharedClient?.role === 'host' && !allowWhileHosting) return false;
      if (!restore || (state !== 'ready' && (!allowFinished || state !== 'finished'))) return false;
      localNamesBeforeSharedRoom.current = null;
      setNames(restore.join('\n'));
      roulette.batchFairnessUpdates(() => {
        roulette.setMarbles(restore);
        if (restore.length > 0) applyWinnerSetting();
      });
      return true;
    },
    [applyWinnerSetting, roulette, sharedClient]
  );

  useEffect(() => {
    if (!standby) return;
    appliedRoster.current = null;
    void hostRound.reset('Shared room stopped');
    restoreLocalNamesIfSafe(true, true);
  }, [hostRound, standby, restoreLocalNamesIfSafe]);

  const getReady = useCallback(
    (value: string, fairnessPrecomputeDelay = 150) => {
      const inputs = getParticipantNames(value);
      if (participantInputError(inputs)) return;
      roulette.batchFairnessUpdates(() => {
        roulette.setMarbles(inputs, fairnessPrecomputeDelay);
        writeLocalStorage(NAMES_STORAGE_KEY, inputs.join(','));
        if (inputs.length > 0) applyWinnerSetting(undefined, undefined, fairnessPrecomputeDelay);
      });
      if (roulette.getFairnessEnabled()) void refreshFairness();
    },
    [applyWinnerSetting, refreshFairness, roulette]
  );

  useEffect(() => {
    if (!ready || guestMode || initializedRef.current) return;
    initializedRef.current = true;

    if (sharedClient?.role === 'host') {
      localNamesBeforeSharedRoom.current = participantNames;
    } else if (!inputError) {
      roulette.setMarbles(participantNames);
      writeLocalStorage(NAMES_STORAGE_KEY, participantNames.join(','));
      if (participantNames.length > 0) applyWinnerSetting();
    }
  }, [applyWinnerSetting, guestMode, inputError, participantNames, ready, roulette, sharedClient]);

  useEffect(() => {
    if (!ready || sharedClient?.role !== 'host' || !sharedClient.currentSnapshot) return;
    applySharedRoster(sharedClient.currentSnapshot);
  }, [applySharedRoster, ready, sharedClient]);

  const editor: Pick<ParticipantInputProps, 'value' | 'error' | 'onChange' | 'onBlur' | 'onShuffle'> = {
    value: names,
    error: sharedClient?.role === 'host' ? null : inputError,
    onChange(value) {
      if (sharedClient?.role === 'host') return;
      namesEdited.current = true;
      setNames(value);
      if (ready && !roulette.getFairnessEnabled()) getReady(value);
    },
    onBlur() {
      if (sharedClient?.role === 'host' || !namesEdited.current || inputError) return;
      namesEdited.current = false;
      const normalized = normalizeParticipantNames(participantNames).join(',');
      if (names !== normalized) {
        setNames(normalized);
        if (ready) getReady(normalized);
      } else if (ready && roulette.getFairnessEnabled()) getReady(names);
    },
    onShuffle() {
      if (!ready) return;
      if (sharedClient?.role !== 'host') return getReady(names, 0);
      const snapshot = sharedClient.currentSnapshot;
      if (
        sharedClient.status === 'connected' &&
        snapshot?.participants.length &&
        (roulette.roundState === 'ready' || roulette.roundState === 'finished')
      ) {
        applySharedRoster(snapshot, 'shuffle');
      }
    },
  };

  return {
    editor,
    localReady: !inputError && participantNames.length > 0,
    captureLocalNames() {
      appliedRoster.current = null;
      localNamesBeforeSharedRoom.current = participantNames;
    },
    forgetLocalNames() {
      localNamesBeforeSharedRoom.current = null;
    },
    clearAppliedRoster() {
      appliedRoster.current = null;
    },
    applySharedRoster,
    restoreLocalNamesIfSafe,
  };
}
