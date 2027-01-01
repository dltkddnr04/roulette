import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HostRound } from './app/hostRound';
import { useGameSettings } from './app/useGameSettings';
import { useGuestCatchUp } from './app/useGuestCatchUp';
import { useManagementSettings } from './app/useManagementSettings';
import { useParticipantEditor } from './app/useParticipantEditor';
import { useRoomSession } from './app/useRoomSession';
import { useRouletteEvents } from './app/useRouletteEvents';
import { useSharedPlayback } from './app/useSharedPlayback';
import { useStableEvent } from './app/useStableEvent';
import { LanguagePicker, useLocale } from './components/LanguagePicker';
import { RoomNotifications } from './components/RoomNotifications';
import { SharedRoomPanel } from './components/SharedRoomPanel';
import { ParticipantInput } from './components/settings/ParticipantInput';
import { ParticipantRoster } from './components/settings/ParticipantRoster';
import { SettingsPanel } from './components/settings/SettingsPanel';
import { translate } from './localization';
import { participantControls } from './room/client/sourceState';
import type { Roulette } from './roulette';
import type { SharedRoomClient, SharedRoomClientEvent } from './sharedRoomClient';
import type { RoomRosterAction, ScheduledRound, SharedPlaybackPatch } from './sharedRoomProtocol';
import { type GamePreferences, readGamePreferences, writeGamePreferences } from './utils/gamePreferences';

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
  const [sharedError, setSharedError] = useState<string | null>(null);
  const [sharedRound, setSharedRound] = useState<ScheduledRound | null>(null);
  const [sharedPreparing, setSharedPreparing] = useState(false);
  const [settingsHidden, setSettingsHidden] = useState(false);
  const [collapsed, setCollapsed] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [toastId, setToastId] = useState(0);
  const toastTimer = useRef<number | null>(null);
  const mounted = useRef(false);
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
  const {
    roomClient,
    sharedClient,
    standby,
    snapshot: sharedSnapshot,
    connectionStatus: sharedConnectionStatus,
    guestSessionState,
    setGuestSessionState,
    routeCode,
    guestMode,
    broadcast,
    restoredHost,
    creating: sharedCreating,
    pendingMode,
    toggleSource: handleRoomSource,
    stop: handleStopSharedRoom,
    leave: handleLeaveSharedRoom,
    join: handleJoinRoomByCode,
  } = useRoomSession({
    roulette,
    notifications: () => preferencesRef.current.notifications,
    isLocked: () => sharedControlsLocked,
    onEvent: (detail, client) => onRoom(detail, client),
    onSync: (client) => {
      if (!client.currentSnapshot) return;
      if (client.role === 'host') applySharedRoster(client.currentSnapshot);
      else requestLateJoinCatchUp(client.currentSnapshot.scheduledRound);
    },
    onError: setSharedError,
    captureNames: () => captureLocalNames(),
    forgetNames: () => forgetLocalNames(),
    restoreNames: () => {
      restoreLocalNamesIfSafe(true, true);
    },
    releaseGame: (reason) => releaseGame(reason),
  });
  const { applyWinnerSetting, generalSettings, environmentSettings, showPhotos, changeShowPhotos, notifications } =
    useGameSettings(roulette, ready, initialPreferences, savePreferences, broadcast, guestMode);
  const guestResultRef = useRef<{ roundId: string; winners: string[] } | null>(null);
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

  const { brandingSettings, fairnessSettings, refreshFairness, handleSettingsTab } = useManagementSettings(
    roulette,
    guestMode,
    showToast
  );

  const {
    editor,
    localReady,
    captureLocalNames,
    forgetLocalNames,
    clearAppliedRoster,
    applySharedRoster,
    restoreLocalNamesIfSafe,
  } = useParticipantEditor({
    roulette,
    ready,
    sharedClient,
    guestMode,
    standby,
    hostRound,
    applyWinnerSetting,
    refreshFairness,
  });
  const controls = participantControls({
    creating: sharedCreating,
    pendingMode,
    preparing: sharedPreparing,
    round: sharedRound?.status,
    hosting: sharedClient?.role === 'host',
    connected: sharedConnectionStatus === 'connected',
    hasRoster: !!sharedSnapshot?.participants.length,
    localReady,
  });
  const { locked: sharedControlsLocked, rosterLocked } = controls;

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
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
      void hostRound.reset('Shared room view closed');
    };
  }, [hostRound]);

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
      }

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
          if (sharedClient.role === 'guest') setGuestSessionState('error');
          cancelLocalPreparation(detail.message);
          setSharedError(detail.message);
          break;
      }
    }
  );

  const onRoom = useStableEvent((detail: SharedRoomClientEvent, sharedClient: SharedRoomClient) => {
    switch (detail.type) {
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

  useEffect(() => {
    if (!ready || sharedClient?.role !== 'guest') return;
    requestLateJoinCatchUp(sharedClient.currentSnapshot?.scheduledRound ?? undefined);
  }, [ready, requestLateJoinCatchUp, sharedClient]);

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

  const releaseGame = (reason: string) => {
    const cancellation = hostRound.reset(reason);
    clearAppliedRoster();
    clearGuestCatchUp();
    guestPreparedRoundRef.current = null;
    guestStartedRoundRef.current = null;
    sharedPlaybackRoundRef.current = null;
    sharedPlaybackSequenceRef.current = -1;
    setGuestPlaybackRoundId(null);
    setSharedRound(null);
    setSharedPreparing(false);
    setSettingsHidden(false);
    return cancellation;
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
    if (editor.error || roulette.getCount() === 0) return;
    setSettingsHidden(true);
    void Promise.resolve(roulette.start()).catch((error) => {
      setSettingsHidden(false);
      showToast(error instanceof Error ? error.message : 'The roulette could not start');
    });
  };

  const activeSharedRoundId = sharedRound?.roundId ?? null;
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
            brandingSettings={brandingSettings}
            fairnessSettings={{ ...fairnessSettings, disabled: sharedControlsLocked }}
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
            {...editor}
            {...controls.editor}
            onStart={onStart}
          />
        </div>
      ) : null}
      {guestMode || sharedClient?.role === 'host' ? (
        <SharedRoomPanel
          client={sharedClient}
          snapshot={sharedSnapshot}
          connectionStatus={sharedConnectionStatus}
          roomCode={routeCode}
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
