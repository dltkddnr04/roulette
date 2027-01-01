import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HostRound } from './app/hostRound';
import { useGameSettings } from './app/useGameSettings';
import { useGuestCatchUp } from './app/useGuestCatchUp';
import { useManagementSettings } from './app/useManagementSettings';
import { useRouletteEvents } from './app/useRouletteEvents';
import { useSharedPlayback } from './app/useSharedPlayback';
import { useStableEvent } from './app/useStableEvent';
import { BroadcastHost } from './broadcast/host';
import { LanguagePicker, useLocale } from './components/LanguagePicker';
import { RoomNotifications } from './components/RoomNotifications';
import { type SharedRoomGuestSessionState, SharedRoomPanel } from './components/SharedRoomPanel';
import { ParticipantInput } from './components/settings/ParticipantInput';
import { ParticipantRoster } from './components/settings/ParticipantRoster';
import { SettingsPanel } from './components/settings/SettingsPanel';
import { translate } from './localization';
import { modeAfterToggle } from './room/client/sourceState';
import type { Roulette } from './roulette';
import {
  createRoomJoinUrl,
  getRoomCodeFromLocation,
  SharedRoomClient,
  type SharedRoomClientEvent,
  type SharedRoomConnectionStatus,
} from './sharedRoomClient';
import {
  hasRoomSource,
  type RoomMode,
  type RoomRosterAction,
  type RoomSnapshot,
  type RoomSource,
  roomRoster,
  type ScheduledRound,
  type SharedPlaybackPatch,
} from './sharedRoomProtocol';
import {
  type GamePreferences,
  preferredMapIndex,
  readGamePreferences,
  writeGamePreferences,
} from './utils/gamePreferences';
import { getParticipantNames, normalizeParticipantNames, participantInputError } from './utils/participants';
import { readLocalStorage, writeLocalStorage } from './utils/storage';

const NAMES_STORAGE_KEY = 'mbr_names';

function initialNames(): string {
  const namesFromUrl = new URLSearchParams(window.location.search).get('names');
  const savedNames = readLocalStorage(NAMES_STORAGE_KEY);
  if (namesFromUrl) return namesFromUrl.replace(/,/g, '\n');
  return savedNames ?? translate('sampleNames');
}

function Toast({ message }: { message: string }) {
  return <output className="toast">{translate(message)}</output>;
}

export function App({ roulette }: { roulette: Roulette }) {
  useLocale();
  const [initialPreferences] = useState(readGamePreferences);
  const preferencesRef = useRef(initialPreferences);
  const savePreferences = useCallback((patch: Partial<GamePreferences>) => {
    preferencesRef.current = { ...preferencesRef.current, ...patch };
    writeGamePreferences(preferencesRef.current);
  }, []);
  const ready = roulette.isReady;
  const initialRoomCode = getRoomCodeFromLocation();
  const [roomRouteActive, setRoomRouteActive] = useState(initialRoomCode !== null);
  const [roomClient, setSharedClient] = useState<SharedRoomClient | null>(() =>
    initialRoomCode ? SharedRoomClient.forGuest(initialRoomCode) : SharedRoomClient.restoreHost()
  );
  const [guestSessionState, setGuestSessionState] = useState<SharedRoomGuestSessionState>(() => {
    if (roomClient?.role !== 'guest') return 'joined';
    return roomClient.currentParticipantId ? 'restoring' : 'error';
  });
  const [sharedSnapshot, setSharedSnapshot] = useState<RoomSnapshot | null>(() => roomClient?.currentSnapshot ?? null);
  const [sharedConnectionStatus, setSharedConnectionStatus] = useState<SharedRoomConnectionStatus>(
    roomClient?.status ?? 'idle'
  );
  // A parked host keeps only the room connection and its in-memory logins.
  // The game, editor and playback controls are fully local while it is parked.
  const standby = sharedSnapshot?.mode === 'standby';
  const sharedClient = standby ? null : roomClient;
  const broadcast = useMemo(
    () => (roomClient?.role === 'host' ? new BroadcastHost(roomClient, preferencesRef.current.notifications) : null),
    [roomClient]
  );
  const { applyWinnerSetting, generalSettings, environmentSettings, showPhotos, changeShowPhotos, notifications } =
    useGameSettings(roulette, ready, initialPreferences, savePreferences, broadcast);
  useEffect(() => () => broadcast?.dispose(), [broadcast]);
  useEffect(() => {
    if (sharedConnectionStatus === 'closed') broadcast?.dispose();
  }, [broadcast, sharedConnectionStatus]);
  // A restored room owns its previous roster but no provider sockets. Keep
  // the switch off until an explicit start, even when sessionStorage survived.
  const [restoredHost, setRestoredHost] = useState(roomClient?.role === 'host');
  const requestedBroadcast = useRef(false);
  useEffect(() => {
    if (
      requestedBroadcast.current &&
      broadcast &&
      sharedConnectionStatus === 'connected' &&
      hasRoomSource(sharedSnapshot?.mode, 'broadcast')
    ) {
      requestedBroadcast.current = false;
      void broadcast.activate();
    }
  }, [broadcast, sharedConnectionStatus, sharedSnapshot?.mode]);
  const [sharedError, setSharedError] = useState<string | null>(null);
  const [sharedCreating, setSharedCreating] = useState(false);
  const [pendingMode, setPendingMode] = useState<RoomMode | null>(null);
  const [sharedRound, setSharedRound] = useState<ScheduledRound | null>(null);
  const [sharedPreparing, setSharedPreparing] = useState(false);
  const initializedRef = useRef(false);
  const [names, setNames] = useState(initialNames);
  const namesEdited = useRef(false);
  const participantNames = useMemo(() => getParticipantNames(names), [names]);
  const inputError = useMemo(() => participantInputError(participantNames), [participantNames]);
  const [settingsHidden, setSettingsHidden] = useState(false);
  const [collapsed, setCollapsed] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [toastId, setToastId] = useState(0);
  const toastTimer = useRef<number | null>(null);
  const mounted = useRef(false);
  const roomCreationRequest = useRef(0);
  const localNamesBeforeSharedRoom = useRef<string[] | null>(null);
  const appliedSharedRosterKeyRef = useRef<string | null>(null);
  const hostRound = useMemo(
    () =>
      new HostRound(roulette, {
        preparing: (value) => {
          setSharedPreparing(value);
          if (value) setSettingsHidden(true);
        },
        scheduled: (round) => {
          setSharedRound(round);
          setSharedError(null);
        },
        error: (message) => {
          setSharedError(message);
          setSettingsHidden(false);
        },
      }),
    [roulette]
  );
  const guestResultRef = useRef<{ roundId: string; winners: string[] } | null>(null);
  const guestMode = sharedClient?.role === 'guest' || roomRouteActive;
  const sharedControlsLocked =
    sharedCreating ||
    pendingMode !== null ||
    sharedPreparing ||
    sharedRound?.status === 'scheduled' ||
    sharedRound?.status === 'running';

  const showToast = useCallback((message: string) => {
    if (!mounted.current) return;
    setToast(message);
    setToastId((id) => id + 1);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 1200);
  }, []);

  const {
    guestPreparedRoundRef,
    guestStartedRoundRef,
    sharedPlaybackRoundRef,
    sharedPlaybackSequenceRef,
    guestPlaybackRoundId,
    setGuestPlaybackRoundId,
    handlePlaybackEvent,
  } = useSharedPlayback({
    roulette,
    ready,
    sharedClient,
    sharedRound,
    hostRound,
    setSharedRound,
    setSharedError,
  });

  const { clearGuestCatchUp, requestLateJoinCatchUp, guestCatchUpRef, handleCatchUp, handleCatchUpFailed } =
    useGuestCatchUp({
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
    });

  const {
    sponsorState,
    fairnessState,
    refreshFairness,
    handleSettingsTab,
    handleSponsorUpload,
    handleSponsorSelect,
    handleSponsorEnabled,
    handleSponsorDelete,
    handleFairnessEnabled,
    handleFairnessMode,
    handleFairnessProfileSelect,
    handleFairnessProfileCreate,
    handleFairnessProfileRename,
    handleFairnessProfileDuplicate,
    handleFairnessAddParticipant,
    handleFairnessRename,
    handleFairnessExcluded,
    handleFairnessActive,
    handleFairnessNewEpoch,
    handleFairnessVoid,
    handleFairnessExport,
    handleFairnessImport,
    handleFairnessDelete,
  } = useManagementSettings(roulette, guestMode, showToast);

  const requestSharedPlaybackControl = useCallback(
    (playback: SharedPlaybackPatch): void => {
      if (!sharedClient || sharedClient.role !== 'host') return;
      // React state can briefly lag the client's authoritative snapshot while
      // a scheduled round transitions to running. Use the snapshot as a
      // fallback so a host input never falls through to local-only control
      // during an active shared round.
      const round = sharedClient.currentSnapshot?.scheduledRound ?? sharedRound;
      if (!round || (round.status !== 'scheduled' && round.status !== 'running')) return;
      sharedClient.requestPlaybackControl(round.roundId, playback);
    },
    [sharedClient, sharedRound]
  );

  useEffect(() => {
    if (!sharedClient) {
      roulette.setPlaybackControlMode('local');
    } else if (sharedClient.role === 'host') {
      roulette.setPlaybackControlMode('shared-host', requestSharedPlaybackControl);
    } else {
      roulette.setPlaybackControlMode('shared-follower');
    }
  }, [requestSharedPlaybackControl, roulette, sharedClient]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      roomCreationRequest.current++;
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
      void hostRound.reset('Shared room view closed');
    };
  }, [hostRound]);

  const applySharedRoster = useCallback(
    (snapshot: RoomSnapshot, mode: 'sync' | 'start' | 'shuffle' = 'sync') => {
      if (!sharedClient || sharedClient.role !== 'host') return;
      // A finished round still owns its visible physics/effects. Apply the
      // latest room roster only while the local session is actually ready;
      // HostRound applies the pending roster immediately before the
      // next preparation.
      if (hostRound.preparing && mode !== 'start') return;
      if (roulette.roundState !== 'ready' && mode === 'sync') return;
      const participantNames = roomRoster(snapshot.participants);
      const rosterKey = snapshot.participants
        .map((participant, index) => `${participant.participantId}:${participant.order}:${participantNames[index]}`)
        .join('\u0000');
      if (mode !== 'shuffle' && appliedSharedRosterKeyRef.current === rosterKey) return;
      appliedSharedRosterKeyRef.current = rosterKey;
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
    appliedSharedRosterKeyRef.current = null;
    void hostRound.reset('Shared room stopped');
    restoreLocalNamesIfSafe(true, true);
  }, [hostRound, standby, restoreLocalNamesIfSafe]);

  useEffect(() => {
    if (!ready || !roomClient) return;
    const photos = roulette.roomPhotos;
    const update = (event: Event) => {
      const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
      const participants = roomClient.currentSnapshot?.participants ?? [];
      if (detail.type === 'room.avatars') photos.accept(participants, detail.images, detail.nextPage);
      else if (
        detail.type === 'closed' ||
        (detail.type === 'error' && (detail.code === 'roster_cleared' || detail.code === 'sharing_disabled'))
      )
        photos.retain([]);
      else if ('snapshot' in detail) photos.retain(participants);
    };
    roomClient.addEventListener('room', update);
    roomClient.watchAvatars();
    return () => {
      roomClient.removeEventListener('room', update);
      photos.retain([]);
    };
  }, [ready, roomClient, roulette]);

  useEffect(() => {
    if (ready) roulette.roomPhotos.show(!standby && showPhotos);
  }, [ready, roulette, showPhotos, standby]);

  const cancelLocalPreparation = useStableEvent((reason: string) => {
    void hostRound.cancel(reason);
    setSettingsHidden(false);
    if (roomClient?.role === 'guest') {
      clearGuestCatchUp();
      guestStartedRoundRef.current = null;
      guestPreparedRoundRef.current = null;
      setGuestPlaybackRoundId(null);
      if (roulette.roundState === 'running') roulette.reset();
    }
  });

  const handleRoomSnapshotEvent = useStableEvent(
    (
      detail: Extract<SharedRoomClientEvent, { type: 'snapshot' | 'joined' | 'scheduled' }>,
      sharedClient: SharedRoomClient
    ) => {
      if (detail.type === 'scheduled') {
        if (sharedClient.role === 'guest' && guestCatchUpRef.current?.roundId !== detail.round.roundId) {
          clearGuestCatchUp();
          setGuestSessionState('joined');
        }
        setSharedRound(detail.round);
        setSharedError(null);
        return;
      }

      const { snapshot } = detail;
      const round = snapshot.scheduledRound;
      if (detail.type === 'joined') {
        const pending = guestCatchUpRef.current;
        if (
          pending &&
          (pending.state === 'requested' || pending.state === 'failed' || pending.roundId !== round?.roundId)
        )
          clearGuestCatchUp();
        setGuestSessionState(guestCatchUpRef.current?.state === 'running' ? 'catching-up' : 'joined');
        setSharedError(null);
      } else {
        setPendingMode((target) => (target === snapshot.mode ? null : target));
      }

      setSharedSnapshot(snapshot);
      if (snapshot.mode === 'standby') {
        setSharedRound(null);
        return;
      }
      if (sharedClient.role === 'host') applySharedRoster(snapshot);
      if (snapshot.status !== 'open' || round?.status === 'cancelled') {
        cancelLocalPreparation('The shared round is no longer active');
        setSharedRound(null);
        return;
      }
      setSharedRound(round ?? null);
      if (sharedClient.role === 'host') {
        hostRound.reconcile(sharedClient, round);
      } else {
        requestLateJoinCatchUp(round);
      }
    }
  );

  const handleRoomTerminalEvent = useStableEvent(
    (
      detail: Extract<SharedRoomClientEvent, { type: 'result' | 'cancelled' | 'closed' | 'error' }>,
      sharedClient: SharedRoomClient
    ) => {
      switch (detail.type) {
        case 'result':
          setSharedSnapshot(detail.snapshot);
          setSharedRound(detail.snapshot.scheduledRound ?? null);
          if (sharedClient.role === 'guest' && detail.result) {
            const localResult = guestResultRef.current;
            if (
              localResult &&
              localResult.roundId === detail.result.roundId &&
              (localResult.winners.length !== detail.result.winners.length ||
                localResult.winners.some((winner, index) => winner !== detail.result?.winners[index]))
            ) {
              showToast('Playback diverged; the host result is authoritative.');
            }
          }
          break;
        case 'cancelled':
        case 'closed':
          if (detail.type === 'closed' && sharedClient.role === 'guest') setGuestSessionState('error');
          cancelLocalPreparation(
            detail.type === 'closed'
              ? `Shared room closed: ${detail.reason}`
              : `Shared round cancelled: ${detail.reason}`
          );
          setSharedSnapshot(detail.snapshot);
          setSharedRound(null);
          setSharedError(detail.reason);
          break;
        case 'error':
          if (
            sharedClient.role === 'host' &&
            (detail.code === 'stale_viewer' || detail.code === 'room_full' || detail.code === 'stale_roster')
          ) {
            // A rejected edit can arrive while the host is viewing another
            // settings tab or preparing a new race. Never cancel that race.
            showToast(detail.message);
            break;
          }
          setPendingMode(null);
          if (sharedClient.role === 'guest') setGuestSessionState('error');
          cancelLocalPreparation(detail.message);
          setSharedError(detail.message);
          break;
      }
    }
  );

  const onRoom = useStableEvent((event: Event) => {
    const sharedClient = roomClient;
    if (!sharedClient || event.currentTarget !== sharedClient) return;
    const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
    switch (detail.type) {
      case 'connection':
        setSharedConnectionStatus(detail.status);
        if (detail.status !== 'connected') setPendingMode(null);
        break;
      case 'snapshot':
      case 'joined':
      case 'scheduled':
        handleRoomSnapshotEvent(detail, sharedClient);
        break;
      case 'started':
      case 'playback-control':
      case 'sync-request':
        handlePlaybackEvent(
          detail,
          sharedClient,
          guestCatchUpRef.current?.state === 'running' ? guestCatchUpRef.current.roundId : null
        );
        break;
      case 'catchup':
        handleCatchUp(detail);
        break;
      case 'catchup-failed':
        handleCatchUpFailed(detail);
        break;
      case 'result':
      case 'cancelled':
      case 'closed':
      case 'error':
        handleRoomTerminalEvent(detail, sharedClient);
        break;
    }
  });

  const syncCurrentRoom = useStableEvent((sharedClient: SharedRoomClient) => {
    setSharedConnectionStatus(sharedClient.status);
    if (sharedClient.currentSnapshot) {
      setSharedSnapshot(sharedClient.currentSnapshot);
      setSharedRound(
        sharedClient.currentSnapshot.mode === 'standby' ? null : (sharedClient.currentSnapshot.scheduledRound ?? null)
      );
      if (sharedClient.role === 'host') applySharedRoster(sharedClient.currentSnapshot);
      else requestLateJoinCatchUp(sharedClient.currentSnapshot.scheduledRound);
    }
  });

  useEffect(() => {
    if (!roomClient) return;
    let active = true;
    roomClient.addEventListener('room', onRoom);
    syncCurrentRoom(roomClient);
    if (roomClient.status === 'idle') {
      void roomClient.connect().catch((error) => {
        if (!active) return;
        if (roomClient.role === 'guest') setGuestSessionState('error');
        setSharedError(error instanceof Error ? error.message : 'Shared room could not reconnect');
      });
    }
    return () => {
      active = false;
      roomClient.removeEventListener('room', onRoom);
    };
  }, [roomClient, onRoom, syncCurrentRoom]);

  useEffect(() => {
    if (!ready || sharedClient?.role !== 'guest') return;
    requestLateJoinCatchUp(sharedClient.currentSnapshot?.scheduledRound ?? undefined);
  }, [ready, requestLateJoinCatchUp, sharedClient]);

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

    roulette.setAutoRecording(initialPreferences.autoRecording);
    roulette.setSkillsEnabled(initialPreferences.skills);
    roulette.setMap(preferredMapIndex(initialPreferences.mapTitle, roulette.getMaps()));
    roulette.setTheme(initialPreferences.theme);
    document.documentElement.classList.toggle('light', initialPreferences.theme === 'light');
    if (sharedClient?.role === 'host') {
      localNamesBeforeSharedRoom.current = participantNames;
    } else if (!inputError) {
      roulette.setMarbles(participantNames);
      writeLocalStorage(NAMES_STORAGE_KEY, participantNames.join(','));
      if (participantNames.length > 0) applyWinnerSetting();
    }
  }, [applyWinnerSetting, guestMode, initialPreferences, inputError, participantNames, ready, roulette, sharedClient]);

  useEffect(() => {
    if (!ready || sharedClient?.role !== 'host' || !sharedClient.currentSnapshot) return;
    applySharedRoster(sharedClient.currentSnapshot);
  }, [applySharedRoster, ready, sharedClient]);

  useRouletteEvents({
    roulette,
    sharedClient,
    sharedRound,
    hostRound,
    guestResultRef,
    setSettingsHidden,
    restoreLocalNamesIfSafe,
    showToast,
    refreshFairness,
  });

  const handleCreateSharedRoom = async (source: RoomSource) => {
    if (sharedCreating || sharedClient?.role === 'host' || roulette.roundState === 'running') return;
    const request = ++roomCreationRequest.current;
    setSharedCreating(true);
    setPendingMode(source);
    setSharedError(null);
    appliedSharedRosterKeyRef.current = null;
    localNamesBeforeSharedRoom.current = getParticipantNames(names);
    try {
      const client = await SharedRoomClient.createHost(source);
      if (!mounted.current || request !== roomCreationRequest.current) {
        client.closeRoom();
        client.disconnect();
        return;
      }
      setSharedClient(client);
      setSharedSnapshot(client.currentSnapshot);
      setSharedConnectionStatus(client.status);
      setSharedError(null);
    } catch (error) {
      if (!mounted.current || request !== roomCreationRequest.current) return;
      localNamesBeforeSharedRoom.current = null;
      setSharedError(error instanceof Error ? error.message : 'Shared room could not be created');
    } finally {
      if (mounted.current && request === roomCreationRequest.current) {
        setSharedCreating(false);
        setPendingMode(null);
      }
    }
  };

  const handleStopSharedRoom = useStableEvent((standbyHost?: BroadcastHost) => {
    const sharedClient = roomClient;
    if (!mounted.current || sharedClient?.role !== 'host') return;
    // A saved-login deletion can finish after the host has resumed QR sharing
    // or opened a different room. Only release the original parked session.
    if (
      standbyHost &&
      (standbyHost !== broadcast || pendingMode !== null || sharedClient.currentSnapshot?.mode !== 'standby')
    )
      return;
    requestedBroadcast.current = false;
    setRestoredHost(false);
    const preparedCancellation = hostRound.reset('Shared room stopped');
    if (sharedRound?.status === 'scheduled') sharedClient.cancelRound(sharedRound.roundId);
    sharedClient.closeRoom();
    sharedClient.disconnect();
    setSharedClient(null);
    setRoomRouteActive(false);
    setSharedSnapshot(null);
    setSharedRound(null);
    setSharedCreating(false);
    setPendingMode(null);
    setSharedError(null);
    appliedSharedRosterKeyRef.current = null;
    guestPreparedRoundRef.current = null;
    guestStartedRoundRef.current = null;
    clearGuestCatchUp();
    sharedPlaybackRoundRef.current = null;
    sharedPlaybackSequenceRef.current = -1;
    setGuestPlaybackRoundId(null);
    if (preparedCancellation) {
      const request = roomCreationRequest.current;
      void preparedCancellation.then(() => {
        if (mounted.current && request === roomCreationRequest.current) restoreLocalNamesIfSafe(true, true);
      });
    } else {
      restoreLocalNamesIfSafe(true, true);
    }
  });

  const handleRoomSource = (source: RoomSource, enabled: boolean) => {
    if (sharedControlsLocked) return;
    if (source === 'broadcast') {
      setRestoredHost(false);
      if (restoredHost && enabled && hasRoomSource(roomClient?.currentSnapshot?.mode, source)) {
        void broadcast?.activate();
        return;
      }
      requestedBroadcast.current = enabled;
    }
    if (!roomClient) {
      if (enabled) void handleCreateSharedRoom(source);
      return;
    }
    const mode = roomClient.currentSnapshot?.mode;
    if (!mode || roomClient.status !== 'connected') return;
    if (enabled === hasRoomSource(mode, source)) return;
    if (!enabled && mode !== 'both' && !broadcast?.hasSessions()) {
      handleStopSharedRoom();
      return;
    }
    if (mode === 'standby') {
      if (roulette.roundState === 'running') return;
      localNamesBeforeSharedRoom.current = getParticipantNames(names);
    }
    const target = modeAfterToggle(mode, source, enabled);
    setPendingMode(target);
    setSharedError(null);
    try {
      roomClient.changeRoster(target);
    } catch {
      setPendingMode(null);
      setSharedError('Shared room is not connected');
    }
  };

  const handleJoinRoomByCode = (roomCode: string) => {
    window.location.assign(createRoomJoinUrl(roomCode));
  };

  const handleLeaveSharedRoom = () => {
    const roomCode = sharedClient?.role === 'guest' ? sharedClient.roomCode : null;
    clearGuestCatchUp();
    sharedClient?.leave();
    sharedClient?.disconnect();
    setSharedClient(null);
    setRoomRouteActive(false);
    setSharedSnapshot(null);
    setSharedRound(null);
    setSharedError(null);
    guestPreparedRoundRef.current = null;
    guestStartedRoundRef.current = null;
    sharedPlaybackRoundRef.current = null;
    sharedPlaybackSequenceRef.current = -1;
    setGuestPlaybackRoundId(null);
    if (roomCode) {
      window.location.assign(createRoomJoinUrl(roomCode));
    } else {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
    }
  };

  const onStart = () => {
    if (!sharedClient && (roulette.roundState === 'ready' || roulette.roundState === 'finished')) {
      restoreLocalNamesIfSafe(roulette.roundState === 'finished');
    }
    if (!ready || (roulette.roundState !== 'ready' && roulette.roundState !== 'finished') || sharedControlsLocked)
      return;
    if (sharedClient?.role === 'host') {
      if (sharedClient.currentSnapshot?.participants.length && sharedClient.status === 'connected')
        void hostRound.start(sharedClient, (snapshot) => applySharedRoster(snapshot, 'start'));
      return;
    }
    if (inputError || roulette.getCount() === 0) return;
    setSettingsHidden(true);
    void Promise.resolve(roulette.start()).catch((error) => {
      setSettingsHidden(false);
      showToast(error instanceof Error ? error.message : 'The roulette could not start');
    });
  };

  const activeSharedRoundId = sharedRound?.roundId ?? null;
  const rosterLocked = sharedControlsLocked || sharedConnectionStatus !== 'connected';
  const changeRoster = (action: RoomRosterAction) => {
    if (rosterLocked) return;
    setSharedError(null);
    const clear = action === 'clear-all' || action === 'clear-broadcast';
    sharedClient?.changeRoster(action, clear ? sharedSnapshot?.revision : undefined);
    if (clear) broadcast?.dismiss();
  };

  return (
    <div>
      <h1 className="sr-only">Marble Roulette - {translate('Random draw')}</h1>
      {!guestMode ? (
        <div id="settings" className={`settings${settingsHidden ? ' hide' : ''}`}>
          <SettingsPanel
            collapsed={collapsed}
            onTabChange={handleSettingsTab}
            onToggle={() => setCollapsed((value) => !value)}
            generalSettings={{ ...generalSettings, disabled: sharedControlsLocked }}
            environmentSettings={{ ...environmentSettings, disabled: sharedControlsLocked }}
            brandingSettings={{
              state: sponsorState,
              onUpload: handleSponsorUpload,
              onSelect: handleSponsorSelect,
              onEnabled: handleSponsorEnabled,
              onDelete: handleSponsorDelete,
            }}
            fairnessSettings={{
              disabled: sharedControlsLocked,
              state: fairnessState,
              onEnabled: (value) => void handleFairnessEnabled(value),
              onModeChange: (value) => void handleFairnessMode(value),
              onProfileSelect: (profileId) => void handleFairnessProfileSelect(profileId),
              onProfileCreate: () => void handleFairnessProfileCreate(),
              onProfileRename: () => void handleFairnessProfileRename(),
              onProfileDuplicate: () => void handleFairnessProfileDuplicate(),
              onAddParticipant: (name) => void handleFairnessAddParticipant(name),
              onRename: (participantId, currentName) => void handleFairnessRename(participantId, currentName),
              onActive: (participantId, active) => void handleFairnessActive(participantId, active),
              onExcluded: (participantId, excluded) => void handleFairnessExcluded(participantId, excluded),
              onNewEpoch: () => void handleFairnessNewEpoch(),
              onVoid: (drawId) => void handleFairnessVoid(drawId),
              onExport: () => void handleFairnessExport(),
              onImport: (value) => void handleFairnessImport(value),
              onDelete: () => void handleFairnessDelete(),
            }}
            sharingSettings={{
              disabled: sharedControlsLocked || (!sharedClient && roulette.roundState === 'running'),
              creating: sharedCreating,
              pendingMode,
              roomCode: roomClient?.role === 'host' ? roomClient.roomCode : null,
              connectionStatus: sharedConnectionStatus,
              snapshot: sharedSnapshot,
              broadcast,
              restoredHost,
              locked: rosterLocked,
              showPhotos,
              onShowPhotos: (value) => {
                changeShowPhotos(value);
              },
              onRosterAction: changeRoster,
              error: sharedError,
              onEnabled: handleRoomSource,
              onStop: handleStopSharedRoom,
              onJoinRoom: handleJoinRoomByCode,
            }}
          />
          <ParticipantInput
            roster={
              sharedClient?.role === 'host' ? (
                <ParticipantRoster
                  participants={sharedSnapshot?.participants ?? []}
                  locked={rosterLocked}
                  photos={roulette.roomPhotos}
                  onEdit={changeRoster}
                />
              ) : undefined
            }
            value={names}
            readOnly={sharedCreating || sharedClient?.role === 'host'}
            error={sharedClient?.role === 'host' ? null : inputError}
            shuffleDisabled={
              sharedControlsLocked ||
              (sharedClient?.role === 'host' &&
                (sharedConnectionStatus !== 'connected' || !sharedSnapshot?.participants.length))
            }
            startDisabled={
              sharedControlsLocked ||
              (sharedClient?.role === 'host'
                ? sharedConnectionStatus !== 'connected' || !sharedSnapshot?.participants.length
                : !!inputError || participantNames.length === 0)
            }
            onChange={(value) => {
              if (sharedClient?.role === 'host') return;
              namesEdited.current = true;
              setNames(value);
              if (ready && !roulette.getFairnessEnabled()) getReady(value);
            }}
            onBlur={() => {
              if (sharedClient?.role === 'host' || !namesEdited.current || inputError) return;
              namesEdited.current = false;
              const normalized = normalizeParticipantNames(participantNames).join(',');
              if (names !== normalized) {
                setNames(normalized);
                if (ready) getReady(normalized);
              } else if (ready && roulette.getFairnessEnabled()) {
                getReady(names);
              }
            }}
            onShuffle={() => {
              if (!ready || sharedControlsLocked) return;
              if (sharedClient?.role === 'host') {
                const snapshot = sharedClient.currentSnapshot;
                if (
                  sharedClient.status === 'connected' &&
                  snapshot?.participants.length &&
                  (roulette.roundState === 'ready' || roulette.roundState === 'finished')
                )
                  applySharedRoster(snapshot, 'shuffle');
              } else getReady(names, 0);
            }}
            onStart={onStart}
          />
        </div>
      ) : null}
      {guestMode || sharedClient?.role === 'host' ? (
        <SharedRoomPanel
          client={sharedClient}
          snapshot={sharedSnapshot}
          connectionStatus={sharedConnectionStatus}
          roomCode={roomRouteActive ? initialRoomCode : null}
          roundStatus={sharedRound?.status ?? sharedSnapshot?.scheduledRound?.status ?? null}
          playbackActive={guestPlaybackRoundId !== null && guestPlaybackRoundId === activeSharedRoundId}
          guestSessionState={guestSessionState}
          error={sharedError}
          onLeave={handleLeaveSharedRoom}
        />
      ) : null}
      <div className="copyright">
        {guestMode ? <LanguagePicker /> : null}
        <span className="copyright-owner">
          &copy; 2026 <a href="https://github.com/dltkddnr04">dltkddnr04</a>
        </span>
        <span className="copyright-attribution">
          {' / Based on '}
          <a href="https://lazygyu.github.io/roulette">Marble Roulette</a> by{' '}
          <a href="https://github.com/lazygyu">LazyGyu</a>
        </span>
      </div>
      {notifications && roomClient?.role === 'host' && broadcast ? (
        <RoomNotifications key={roomClient.roomCode} client={roomClient} host={broadcast} />
      ) : null}
      {toast ? <Toast key={`${toastId}-${toast}`} message={toast} /> : null}
    </div>
  );
}
