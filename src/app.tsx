import type { ChangeEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BroadcastHost } from './broadcast/host';
import { LanguagePicker, useLocale } from './components/LanguagePicker';
import { RoomNotifications } from './components/RoomNotifications';
import { type SharedRoomGuestSessionState, SharedRoomPanel } from './components/SharedRoomPanel';
import { ParticipantInput } from './components/settings/ParticipantInput';
import { ParticipantRoster } from './components/settings/ParticipantRoster';
import { SettingsPanel } from './components/settings/SettingsPanel';
import type { EditedRange, WinnerType } from './components/settings/WinnerSettings';
import type { FairnessState } from './fairness';
import { translate } from './localization';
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
  type ReplayDescriptor,
  type RoomMode,
  type RoomRosterAction,
  type RoomSnapshot,
  type RoomSource,
  roomRoster,
  type ScheduledRound,
  type SharedPlaybackPatch,
} from './sharedRoomProtocol';
import type { SponsorState } from './sponsorStore';
import {
  type GamePreferences,
  normalizeWinnerPreferences,
  preferredMapIndex,
  readGamePreferences,
  writeGamePreferences,
} from './utils/gamePreferences';
import { getParticipantNames, normalizeParticipantNames, participantInputError } from './utils/participants';
import { readLocalStorage, writeLocalStorage } from './utils/storage';

const NAMES_STORAGE_KEY = 'mbr_names';
const RENDER_SCALE_STORAGE_KEY = 'mbr_render_scale';

function initialNames(): string {
  const namesFromUrl = new URLSearchParams(window.location.search).get('names');
  const savedNames = readLocalStorage(NAMES_STORAGE_KEY);
  if (namesFromUrl) return namesFromUrl.replace(/,/g, '\n');
  return savedNames ?? translate('sampleNames');
}

function sameReplayIdentity(left: ReplayDescriptor, right: ReplayDescriptor): boolean {
  return (
    left.version === right.version &&
    (left.rulesetVersion ?? 1) === (right.rulesetVersion ?? 1) &&
    left.seed === right.seed &&
    left.mapIndex === right.mapIndex &&
    left.skillsEnabled === right.skillsEnabled &&
    left.winnerRange.start === right.winnerRange.start &&
    left.winnerRange.end === right.winnerRange.end &&
    left.participants.length === right.participants.length &&
    left.participants.every((participant, index) => participant === right.participants[index])
  );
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
  const [showPhotos, setShowPhotos] = useState(initialPreferences.showPhotos);
  const [notifications, setNotifications] = useState(initialPreferences.notifications);
  const broadcast = useMemo(
    () => (roomClient?.role === 'host' ? new BroadcastHost(roomClient, preferencesRef.current.notifications) : null),
    [roomClient]
  );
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
  const [winnerType, setWinnerType] = useState<WinnerType>(initialPreferences.winner.type);
  const [rank, setRank] = useState(String(initialPreferences.winner.rank));
  const [rangeStart, setRangeStart] = useState(String(initialPreferences.winner.start));
  const [rangeEnd, setRangeEnd] = useState(String(initialPreferences.winner.end));
  const [mapIndex, setMapIndex] = useState(() => preferredMapIndex(initialPreferences.mapTitle, roulette.getMaps()));
  const [renderScale, setRenderScale] = useState(roulette.getRenderScale());
  const [autoRecording, setAutoRecording] = useState(initialPreferences.autoRecording);
  const [useSkills, setUseSkills] = useState(initialPreferences.skills);
  const [darkMode, setDarkMode] = useState(initialPreferences.theme === 'dark');
  const [sponsorState, setSponsorState] = useState<SponsorState | null>(null);
  const [fairnessState, setFairnessState] = useState<FairnessState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [toastId, setToastId] = useState(0);
  const toastTimer = useRef<number | null>(null);
  const settingsTimer = useRef<number | null>(null);
  const localNamesBeforeSharedRoom = useRef<string[] | null>(null);
  const appliedSharedRosterKeyRef = useRef<string | null>(null);
  const activeHostRound = useRef<string | null>(null);
  const guestRetryTimer = useRef<number | null>(null);
  const sharedPreparedTokenRef = useRef<string | null>(null);
  const sharedStartInFlightRef = useRef(false);
  const sharedStartRequestRef = useRef(0);
  const guestResultRef = useRef<{ roundId: string; winners: string[] } | null>(null);
  const guestPreparedRoundRef = useRef<string | null>(null);
  const guestStartedRoundRef = useRef<string | null>(null);
  const guestCatchUpRef = useRef<{
    roundId: string;
    requestId: string;
    attempt: number;
    state: 'requested' | 'running' | 'started' | 'failed';
  } | null>(null);
  const sharedPlaybackRoundRef = useRef<string | null>(null);
  const sharedPlaybackSequenceRef = useRef(-1);
  const [guestPlaybackRoundId, setGuestPlaybackRoundId] = useState<string | null>(null);
  const guestMode = sharedClient?.role === 'guest' || roomRouteActive;
  const sharedControlsLocked =
    sharedCreating ||
    pendingMode !== null ||
    sharedPreparing ||
    sharedRound?.status === 'scheduled' ||
    sharedRound?.status === 'running';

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
    [clearGuestCatchUp, ready, sharedClient]
  );

  const showToast = useCallback((message: string) => {
    setToast(message);
    setToastId((id) => id + 1);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 1200);
  }, []);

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
    return () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    };
  }, []);

  const refreshSponsors = useCallback(async () => {
    try {
      setSponsorState(await roulette.getSponsorState());
    } catch (error) {
      console.warn('Sponsor controls unavailable', error);
    }
  }, [roulette]);

  const settingsTab = useRef('general');
  const fairnessRefresh = useRef(0);
  const refreshFairness = useCallback(async () => {
    if (guestMode || settingsTab.current !== 'fairness') return;
    const request = ++fairnessRefresh.current;
    try {
      const next = await roulette.getFairnessState({ deferDrawDetails: true });
      if (request === fairnessRefresh.current) setFairnessState(next);
    } catch (error) {
      console.warn('Fairness controls unavailable', error);
    }
  }, [guestMode, roulette]);

  // A full history snapshot can include many rounds and member lists.
  // Only the open settings tab needs a UI copy of this data.
  const handleSettingsTab = useCallback(
    (id: string) => {
      settingsTab.current = id;
      if (id === 'fairness') {
        void refreshFairness();
      } else {
        fairnessRefresh.current++;
        setFairnessState(null);
      }
      if (id === 'branding') void refreshSponsors();
    },
    [refreshFairness, refreshSponsors]
  );

  const applyWinnerSetting = useCallback(
    (nextType: WinnerType = winnerType, edited?: EditedRange, fairnessPrecomputeDelay?: number) => {
      const winner = normalizeWinnerPreferences(nextType, rank, rangeStart, rangeEnd, edited);
      let start: number;
      let end: number;
      switch (nextType) {
        case 'first':
          start = end = 1;
          break;
        case 'last':
          start = end = roulette.getCount();
          break;
        case 'multi':
          start = winner.start;
          end = winner.end;
          break;
        case 'custom':
          start = end = winner.rank;
          break;
      }

      // The session clips against the current roster. Keep the requested
      // values in the editor so a later, larger roster can use them.
      roulette.setWinnerRange(Math.max(1, start) - 1, Math.max(1, end) - 1, fairnessPrecomputeDelay);
    },
    [rangeEnd, rangeStart, rank, roulette, winnerType]
  );

  const applySharedRoster = useCallback(
    (snapshot: RoomSnapshot, mode: 'sync' | 'start' | 'shuffle' = 'sync') => {
      if (!sharedClient || sharedClient.role !== 'host') return;
      // A finished round still owns its visible physics/effects. Apply the
      // latest room roster only while the local session is actually ready;
      // handleSharedStart applies the pending roster immediately before the
      // next preparation.
      if (sharedStartInFlightRef.current && mode !== 'start') return;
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
    [applyWinnerSetting, roulette, sharedClient]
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
    activeHostRound.current = null;
    restoreLocalNamesIfSafe(true, true);
  }, [standby, restoreLocalNamesIfSafe]);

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

  const activateHostRound = useCallback(
    (roundId: string) => {
      const token = sharedPreparedTokenRef.current;
      if (!token || sharedClient?.role !== 'host') return;
      sharedPreparedTokenRef.current = null;
      sharedStartInFlightRef.current = false;
      setSharedPreparing(false);
      if (roulette.activatePreparedRound(token)) {
        activeHostRound.current = roundId;
      } else {
        sharedClient.cancelRound(roundId);
        setSharedError('The shared round could not be activated');
        setSettingsHidden(false);
        void roulette.cancelPreparedRound(token, 'Shared round activation failed');
      }
    },
    [roulette, sharedClient]
  );

  useEffect(() => {
    const sharedClient = roomClient;
    if (!sharedClient) return;
    const cancelLocalPreparation = (reason: string) => {
      sharedStartRequestRef.current += 1;
      setSettingsHidden(false);
      if (sharedClient.role === 'guest') {
        clearGuestCatchUp();
        guestStartedRoundRef.current = null;
        guestPreparedRoundRef.current = null;
        setGuestPlaybackRoundId(null);
        if (roulette.roundState === 'running') roulette.reset();
      }
      const token = sharedPreparedTokenRef.current;
      if (!token) return;
      sharedPreparedTokenRef.current = null;
      void roulette.cancelPreparedRound(token, reason);
    };
    const onRoom = (event: Event) => {
      const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
      switch (detail.type) {
        case 'connection':
          setSharedConnectionStatus(detail.status);
          if (detail.status !== 'connected') setPendingMode(null);
          break;
        case 'snapshot':
          setPendingMode((target) => (target === detail.snapshot.mode ? null : target));
          setSharedSnapshot(detail.snapshot);
          setSharedRound(detail.snapshot.mode === 'standby' ? null : (detail.snapshot.scheduledRound ?? null));
          if (detail.snapshot.mode === 'standby') break;
          if (sharedClient.role === 'host') {
            const round = detail.snapshot.scheduledRound;
            if (round?.status === 'running' && sharedPreparedTokenRef.current) {
              activateHostRound(round.roundId);
            } else if (
              (round?.status === 'scheduled' || round?.status === 'running') &&
              !sharedPreparedTokenRef.current &&
              !sharedStartInFlightRef.current &&
              activeHostRound.current !== round.roundId
            ) {
              // A reload or a lost schedule acknowledgement can leave the
              // room with a round for which this host has no prepared world.
              sharedClient.cancelRound(round.roundId);
              setSharedError('The previous shared round was cancelled after reconnect.');
            }
            applySharedRoster(detail.snapshot);
          } else requestLateJoinCatchUp(detail.snapshot.scheduledRound);
          if (detail.snapshot.status !== 'open' || detail.snapshot.scheduledRound?.status === 'cancelled') {
            cancelLocalPreparation('The shared round is no longer active');
            setSharedRound(null);
            sharedStartInFlightRef.current = false;
            setSharedPreparing(false);
            setSettingsHidden(false);
          }
          break;
        case 'joined':
          if (sharedClient.role === 'guest') {
            const pending = guestCatchUpRef.current;
            if (
              pending?.state === 'requested' ||
              pending?.state === 'failed' ||
              (pending && pending.roundId !== detail.snapshot.scheduledRound?.roundId)
            )
              clearGuestCatchUp();
            setGuestSessionState(guestCatchUpRef.current?.state === 'running' ? 'catching-up' : 'joined');
            setSharedError(null);
          }
          setSharedSnapshot(detail.snapshot);
          setSharedRound(detail.snapshot.scheduledRound ?? null);
          requestLateJoinCatchUp(detail.snapshot.scheduledRound);
          if (detail.snapshot.status !== 'open' || detail.snapshot.scheduledRound?.status === 'cancelled') {
            cancelLocalPreparation('The shared round is no longer active');
            setSharedRound(null);
            sharedStartInFlightRef.current = false;
            setSharedPreparing(false);
            setSettingsHidden(false);
          }
          break;
        case 'scheduled':
          if (sharedClient.role === 'guest' && guestCatchUpRef.current?.roundId !== detail.round.roundId) {
            clearGuestCatchUp();
            setGuestSessionState('joined');
          }
          setSharedRound(detail.round);
          setSharedError(null);
          break;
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
              activateHostRound(detail.round.roundId);
            } else if (
              sharedClient.role === 'guest' &&
              guestPreparedRoundRef.current === detail.round.roundId &&
              guestStartedRoundRef.current !== detail.round.roundId
            ) {
              guestStartedRoundRef.current = detail.round.roundId;
              setGuestPlaybackRoundId(detail.round.roundId);
              void Promise.resolve(roulette.start()).catch((error) => {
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
            !(
              sharedClient.role === 'guest' &&
              guestCatchUpRef.current?.roundId === detail.roundId &&
              guestCatchUpRef.current.state === 'running'
            )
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
        case 'catchup': {
          if (sharedClient.role !== 'guest') break;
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
            break;
          }

          pending.state = 'running';
          setGuestSessionState('catching-up');
          void roulette
            .startSharedReplayCatchUp(detail.round.replay, detail.physicsTick, detail.playback, () =>
              Math.max(0, sharedClient.getEstimatedServerTime() - detail.sampledAt)
            )
            .then(() => {
              if (guestCatchUpRef.current !== pending) return;
              const latestRound = sharedClient.currentSnapshot?.scheduledRound;
              if (!latestRound || latestRound.status === 'cancelled' || latestRound.roundId !== pending.roundId) return;
              const latestMatches =
                latestRound?.roundId === detail.round.roundId &&
                sameReplayIdentity(latestRound.replay, detail.round.replay);
              const latestStatusRank: Record<ScheduledRound['status'], number> = {
                scheduled: 0,
                running: 1,
                finished: 2,
                cancelled: 2,
              };
              const roundToApply = latestMatches
                ? {
                    ...detail.round,
                    status:
                      latestStatusRank[latestRound.status] > latestStatusRank[detail.round.status]
                        ? latestRound.status
                        : detail.round.status,
                    ...(latestRound.playbackSequence > detail.round.playbackSequence
                      ? {
                          playback: latestRound.playback,
                          playbackEffectiveAt: latestRound.playbackEffectiveAt,
                          playbackSequence: latestRound.playbackSequence,
                        }
                      : {}),
                  }
                : detail.round;
              const sampledStateIsStillCurrent =
                roundToApply.playbackSequence <= detail.playbackSequence ||
                sharedClient.getEstimatedServerTime() < roundToApply.playbackEffectiveAt;
              const playbackToApply = sampledStateIsStillCurrent ? detail.playback : roundToApply.playback;
              const playbackSequenceToApply = sampledStateIsStillCurrent
                ? detail.playbackSequence
                : roundToApply.playbackSequence;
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
          break;
        }
        case 'catchup-failed': {
          if (sharedClient.role !== 'guest') break;
          const pending = guestCatchUpRef.current;
          if (
            pending?.requestId !== detail.requestId ||
            pending.roundId !== detail.roundId ||
            (pending.state !== 'requested' && pending.state !== 'running')
          ) {
            break;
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
          break;
        }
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
          cancelLocalPreparation(`Shared round cancelled: ${detail.reason}`);
          setSharedSnapshot(detail.snapshot);
          setSharedRound(null);
          sharedStartInFlightRef.current = false;
          setSharedPreparing(false);
          setSharedError(detail.reason);
          setSettingsHidden(false);
          break;
        case 'closed':
          if (sharedClient.role === 'guest') setGuestSessionState('error');
          cancelLocalPreparation(`Shared room closed: ${detail.reason}`);
          setSharedSnapshot(detail.snapshot);
          setSharedRound(null);
          sharedStartInFlightRef.current = false;
          setSharedPreparing(false);
          setSharedError(detail.reason);
          setSettingsHidden(false);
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
          sharedStartInFlightRef.current = false;
          setSharedError(detail.message);
          setSharedPreparing(false);
          setSettingsHidden(false);
          break;
      }
    };
    sharedClient.addEventListener('room', onRoom);
    setSharedConnectionStatus(sharedClient.status);
    if (sharedClient.currentSnapshot) {
      setSharedSnapshot(sharedClient.currentSnapshot);
      setSharedRound(
        sharedClient.currentSnapshot.mode === 'standby' ? null : (sharedClient.currentSnapshot.scheduledRound ?? null)
      );
      if (sharedClient.role === 'host') applySharedRoster(sharedClient.currentSnapshot);
      else requestLateJoinCatchUp(sharedClient.currentSnapshot.scheduledRound);
    }
    if (sharedClient.status === 'idle') {
      if (sharedClient.role === 'host') {
        void sharedClient.connect().catch((error) => {
          setSharedError(error instanceof Error ? error.message : 'Shared room could not reconnect');
        });
      } else {
        // A playback-page guest is constructed from the stored participant
        // session. Resume it after the room listener is installed so the
        // joined snapshot can drive the existing replay scheduler.
        void sharedClient.connect().catch((error) => {
          setGuestSessionState('error');
          setSharedError(error instanceof Error ? error.message : 'Shared room could not reconnect');
        });
      }
    }
    return () => sharedClient.removeEventListener('room', onRoom);
  }, [
    activateHostRound,
    applySharedRoster,
    clearGuestCatchUp,
    requestLateJoinCatchUp,
    roulette,
    roomClient,
    showToast,
  ]);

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

  useEffect(() => {
    const onGoal = (event: Event) => {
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
      if (sharedClient?.role === 'host' && round && activeHostRound.current === round.roundId) {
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
    };
    const onMessage = (event: Event) => {
      const message = (event as CustomEvent<string>).detail;
      if (typeof message === 'string') showToast(message);
      if (roulette.roundState === 'ready') {
        restoreLocalNamesIfSafe();
        setSettingsHidden(false);
      }
    };
    const onStartCancelled = () => {
      if (roulette.roundState !== 'running') {
        restoreLocalNamesIfSafe();
        setSettingsHidden(false);
      }
    };
    roulette.addEventListener('goal', onGoal);
    roulette.addEventListener('message', onMessage);
    roulette.addEventListener('startcancelled', onStartCancelled);
    roulette.addEventListener('fairness', refreshFairness);
    return () => {
      roulette.removeEventListener('goal', onGoal);
      roulette.removeEventListener('message', onMessage);
      roulette.removeEventListener('startcancelled', onStartCancelled);
      roulette.removeEventListener('fairness', refreshFairness);
    };
  }, [refreshFairness, restoreLocalNamesIfSafe, roulette, sharedClient, sharedRound, showToast]);

  useEffect(
    () => () => {
      if (settingsTimer.current !== null) {
        window.clearTimeout(settingsTimer.current);
        settingsTimer.current = null;
      }
    },
    []
  );

  const handleWinnerType = (type: WinnerType) => {
    const winner = normalizeWinnerPreferences(type, rank, rangeStart, rangeEnd);
    setRank(String(winner.rank));
    setRangeStart(String(winner.start));
    setRangeEnd(String(winner.end));
    setWinnerType(type);
    savePreferences({ winner });
    applyWinnerSetting(type);
  };

  const handleRangeChange = (field: EditedRange, value: string) => {
    if (field === 'start') setRangeStart(value);
    else setRangeEnd(value);
    if (winnerType === 'multi' && value !== '') {
      const winner = normalizeWinnerPreferences(
        'multi',
        rank,
        field === 'start' ? value : rangeStart,
        field === 'end' ? value : rangeEnd,
        field
      );
      savePreferences({ winner });
    }
  };

  const handleRangeBlur = (field: EditedRange) => {
    if (winnerType !== 'multi') return;
    const winner = normalizeWinnerPreferences('multi', rank, rangeStart, rangeEnd, field);
    setRangeStart(String(winner.start));
    setRangeEnd(String(winner.end));
    savePreferences({ winner });
    applyWinnerSetting('multi', field);
  };

  const handleSponsorUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.currentTarget.files ? Array.from(event.currentTarget.files) : [];
    event.currentTarget.value = '';
    for (const file of files) {
      try {
        await roulette.addSponsorAsset(file);
      } catch (error) {
        console.warn('Sponsor upload failed', error);
        showToast('Unable to save sponsor image');
      }
    }
    await refreshSponsors();
  };

  const handleSponsorSelect = async (assetId: string | null) => {
    try {
      await roulette.selectSponsorAsset(assetId);
      await refreshSponsors();
    } catch (error) {
      console.warn('Sponsor selection failed', error);
    }
  };

  const handleSponsorEnabled = async (enabled: boolean) => {
    try {
      await roulette.setSponsorsEnabled(enabled);
      await refreshSponsors();
    } catch (error) {
      console.warn('Sponsor setting failed', error);
      await refreshSponsors();
    }
  };

  const handleSponsorDelete = async () => {
    const assetId = sponsorState?.selectedAssetId;
    if (!assetId) return;
    try {
      await roulette.deleteSponsorAsset(assetId);
      await refreshSponsors();
    } catch (error) {
      console.warn('Sponsor deletion failed', error);
    }
  };

  const handleFairnessEnabled = async (enabled: boolean) => {
    try {
      await roulette.setFairnessEnabled(enabled);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness is unavailable');
      await refreshFairness();
    }
  };

  const handleFairnessMode = async (mode: FairnessState['mode']) => {
    try {
      await roulette.setFairnessMode(mode);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness mode could not be changed');
    }
  };

  const handleFairnessProfileSelect = async (profileId: string) => {
    try {
      await roulette.selectFairnessProfile(profileId);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be selected');
      await refreshFairness();
    }
  };

  const handleFairnessProfileCreate = async () => {
    const name = window.prompt(translate('New fairness profile name'), translate('New profile'));
    if (name === null) return;
    try {
      const profile = await roulette.createFairnessProfile(name);
      await roulette.selectFairnessProfile(profile.id);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be created');
    }
  };

  const handleFairnessProfileRename = async () => {
    const profile = fairnessState?.profiles.find((candidate) => candidate.id === fairnessState.activeProfileId);
    if (!profile) return;
    const name = window.prompt(translate('Rename fairness profile'), profile.name);
    if (name === null) return;
    try {
      await roulette.renameFairnessProfile(profile.id, name);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be renamed');
    }
  };

  const handleFairnessProfileDuplicate = async () => {
    const profile = fairnessState?.profiles.find((candidate) => candidate.id === fairnessState.activeProfileId);
    if (!profile) return;
    const name = window.prompt(translate('Duplicate fairness profile'), `${profile.name} copy`);
    if (name === null) return;
    try {
      const duplicate = await roulette.duplicateFairnessProfile(profile.id, name);
      await roulette.selectFairnessProfile(duplicate.id);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness profile could not be duplicated');
    }
  };

  const handleFairnessAddParticipant = async (name: string) => {
    try {
      await roulette.addFairnessParticipant(name);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant could not be added');
    }
  };

  const handleFairnessRename = async (participantId: string, currentName: string) => {
    const nextName = window.prompt(translate('Rename fairness participant'), currentName);
    if (nextName === null) return;
    try {
      await roulette.renameFairParticipant(participantId, nextName);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant could not be renamed');
    }
  };

  const handleFairnessExcluded = async (participantId: string, excluded: boolean) => {
    try {
      await roulette.setFairnessParticipantExcluded(participantId, excluded);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant exclusion could not be changed');
      await refreshFairness();
    }
  };

  const handleFairnessActive = async (participantId: string, active: boolean) => {
    try {
      await roulette.setFairnessParticipantActive(participantId, active);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Participant activity could not be changed');
      await refreshFairness();
    }
  };

  const handleFairnessNewEpoch = async () => {
    try {
      await roulette.startNewFairnessEpoch();
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness epoch could not be started');
    }
  };

  const handleFairnessVoid = async (drawId: string) => {
    if (!window.confirm(translate('Void this fairness draw?'))) return;
    try {
      await roulette.voidFairnessDraw(drawId);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness draw could not be voided');
    }
  };

  const handleFairnessExport = async () => {
    try {
      const data = await roulette.exportFairnessData();
      const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = 'marble-roulette-fairness.json';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness data could not be exported');
    }
  };

  const handleFairnessImport = async (file: File) => {
    if (!window.confirm(translate('Import this fairness data as a new profile?'))) return;
    try {
      await roulette.importFairnessData(await file.text());
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness data could not be imported');
    }
  };

  const handleFairnessDelete = async () => {
    if (!window.confirm(translate('Delete fairness history for this profile?'))) return;
    try {
      await roulette.deleteFairnessData();
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness history could not be deleted');
    }
  };

  const handleCreateSharedRoom = async (source: RoomSource) => {
    if (sharedCreating || sharedClient?.role === 'host' || roulette.roundState === 'running') return;
    setSharedCreating(true);
    setPendingMode(source);
    setSharedError(null);
    appliedSharedRosterKeyRef.current = null;
    localNamesBeforeSharedRoom.current = getParticipantNames(names);
    try {
      const client = await SharedRoomClient.createHost(source);
      setSharedClient(client);
      setSharedSnapshot(client.currentSnapshot);
      setSharedConnectionStatus(client.status);
      setSharedError(null);
    } catch (error) {
      localNamesBeforeSharedRoom.current = null;
      setSharedError(error instanceof Error ? error.message : 'Shared room could not be created');
    } finally {
      setSharedCreating(false);
      setPendingMode(null);
    }
  };

  const handleStopSharedRoom = () => {
    const sharedClient = roomClient;
    if (!sharedClient || sharedClient.role !== 'host') return;
    requestedBroadcast.current = false;
    setRestoredHost(false);
    sharedStartRequestRef.current += 1;
    let preparedCancellation: Promise<boolean> | null = null;
    if (sharedPreparedTokenRef.current) {
      const token = sharedPreparedTokenRef.current;
      sharedPreparedTokenRef.current = null;
      preparedCancellation = roulette.cancelPreparedRound(token, 'Shared room stopped');
    }
    if (sharedRound?.status === 'scheduled') sharedClient.cancelRound(sharedRound.roundId);
    if (sharedClient.role === 'host') sharedClient.closeRoom();
    sharedClient.disconnect();
    activeHostRound.current = null;
    setSharedClient(null);
    setRoomRouteActive(false);
    setSharedSnapshot(null);
    setSharedRound(null);
    sharedStartInFlightRef.current = false;
    setSharedPreparing(false);
    setSharedCreating(false);
    setPendingMode(null);
    setSharedError(null);
    appliedSharedRosterKeyRef.current = null;
    guestPreparedRoundRef.current = null;
    guestStartedRoundRef.current = null;
    guestCatchUpRef.current = null;
    sharedPlaybackRoundRef.current = null;
    sharedPlaybackSequenceRef.current = -1;
    setGuestPlaybackRoundId(null);
    if (preparedCancellation) {
      void preparedCancellation.then(
        () => restoreLocalNamesIfSafe(true, true),
        () => undefined
      );
    } else {
      restoreLocalNamesIfSafe(true, true);
    }
  };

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
    const target: RoomMode = enabled
      ? mode === 'standby'
        ? source
        : 'both'
      : mode !== 'both'
        ? 'standby'
        : source === 'sharing'
          ? 'broadcast'
          : 'sharing';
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

  const handleSharedStart = async () => {
    if (!sharedClient || sharedClient.role !== 'host' || sharedPreparing || sharedStartInFlightRef.current) return;
    const requestId = sharedStartRequestRef.current + 1;
    sharedStartRequestRef.current = requestId;
    sharedStartInFlightRef.current = true;
    setSettingsHidden(true);
    setSharedPreparing(true);
    let preparedToken: string | null = null;
    let preparationId: string | undefined;
    try {
      const snapshot = await sharedClient.prepareRoster();
      preparationId = snapshot.preparation?.id;
      if (sharedStartRequestRef.current !== requestId || !sharedStartInFlightRef.current) return;
      if (!preparationId || !snapshot.participants.length) throw new Error('The shared round could not be prepared');
      applySharedRoster(snapshot, 'start');
      const prepared = await roulette.prepareRoundForSharedStart();
      if (!prepared) throw new Error('The shared round could not be prepared');
      preparedToken = prepared.token;
      if (sharedStartRequestRef.current !== requestId || !sharedStartInFlightRef.current) {
        await roulette.cancelPreparedRound(prepared.token, 'Shared room stopped');
        setSettingsHidden(false);
        return;
      }
      sharedPreparedTokenRef.current = prepared.token;
      const round = await sharedClient.scheduleRound(prepared.replay, roulette.getPlaybackState(), preparationId);
      preparationId = undefined;
      if (sharedStartRequestRef.current !== requestId || !sharedStartInFlightRef.current) {
        sharedClient.cancelRound(round.roundId);
        await roulette.cancelPreparedRound(prepared.token, 'Shared room stopped');
        setSettingsHidden(false);
        return;
      }
      setSharedRound(round);
      setSharedError(null);
    } catch (error) {
      if (preparedToken) await roulette.cancelPreparedRound(preparedToken, 'Shared round scheduling failed');
      if (sharedStartRequestRef.current !== requestId) {
        setSettingsHidden(false);
        return;
      }
      sharedPreparedTokenRef.current = null;
      sharedStartInFlightRef.current = false;
      setSharedPreparing(false);
      setSettingsHidden(false);
      setSharedError(error instanceof Error ? error.message : 'Shared round could not be scheduled');
    } finally {
      if (preparationId) sharedClient.releaseRoster(preparationId);
    }
  };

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
        activateHostRound(round.roundId);
      } else {
        if (guestStartedRoundRef.current === round.roundId) return;
        guestStartedRoundRef.current = round.roundId;
        setGuestPlaybackRoundId(round.roundId);
        void Promise.resolve(roulette.start()).catch((error) => {
          guestStartedRoundRef.current = null;
          setGuestPlaybackRoundId((current) => (current === round.roundId ? null : current));
          setSharedError(error instanceof Error ? error.message : 'Shared round could not start');
        });
      }
    });
    return cancel;
  }, [activateHostRound, ready, roulette, sharedClient, sharedRound?.roundId, sharedRound?.startAt]);

  const maps = roulette.getMaps();
  const onStart = () => {
    if (!sharedClient && (roulette.roundState === 'ready' || roulette.roundState === 'finished')) {
      restoreLocalNamesIfSafe(roulette.roundState === 'finished');
    }
    if (!ready || (roulette.roundState !== 'ready' && roulette.roundState !== 'finished') || sharedControlsLocked)
      return;
    if (sharedClient?.role === 'host') {
      if (sharedClient.currentSnapshot?.participants.length && sharedClient.status === 'connected')
        void handleSharedStart();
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
            generalSettings={{
              disabled: sharedControlsLocked,
              maps,
              mapIndex,
              onMapChange: (index) => {
                const map = maps.find((entry) => entry.index === index);
                if (!ready || !map) return;
                roulette.setMap(index);
                setMapIndex(index);
                savePreferences({ mapTitle: map.title });
              },
              autoRecording,
              onAutoRecordingChange: (value) => {
                roulette.setAutoRecording(value);
                setAutoRecording(value);
                savePreferences({ autoRecording: value });
              },
              useSkills,
              onSkillsChange: (value) => {
                roulette.setSkillsEnabled(value);
                setUseSkills(value);
                savePreferences({ skills: value });
              },
              winnerSettings: {
                winnerType,
                rank,
                rangeStart,
                rangeEnd,
                onSelect: handleWinnerType,
                onRankChange: (value) => {
                  setRank(value);
                  setWinnerType('custom');
                  if (value !== '')
                    savePreferences({ winner: normalizeWinnerPreferences('custom', value, rangeStart, rangeEnd) });
                },
                onRangeChange: handleRangeChange,
                onRangeBlur: handleRangeBlur,
              },
            }}
            environmentSettings={{
              disabled: sharedControlsLocked,
              renderScale,
              onRenderScaleChange: (value) => {
                writeLocalStorage(RENDER_SCALE_STORAGE_KEY, String(value));
                roulette.setRenderScale(value);
                setRenderScale(value);
              },
              notifications,
              onNotificationsChange: (enabled) => {
                setNotifications(enabled);
                savePreferences({ notifications: enabled });
                broadcast?.setNotifications(enabled);
              },
              darkMode,
              onDarkModeChange: (value) => {
                roulette.setTheme(value ? 'dark' : 'light');
                document.documentElement.classList.toggle('light', !value);
                setDarkMode(value);
                savePreferences({ theme: value ? 'dark' : 'light' });
              },
            }}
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
                setShowPhotos(value);
                savePreferences({ showPhotos: value });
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
