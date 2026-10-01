import type { ChangeEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type SharedRoomGuestSessionState, SharedRoomPanel } from './components/SharedRoomPanel';
import { ParticipantInput } from './components/settings/ParticipantInput';
import { SettingsPanel } from './components/settings/SettingsPanel';
import type { EditedRange, WinnerType } from './components/settings/WinnerSettings';
import type { FairnessState } from './fairness';
import { translateElement, translateTree } from './localization';
import type { WinnerRange } from './options';
import type { Roulette } from './roulette';
import {
  createRoomJoinUrl,
  getRoomCodeFromLocation,
  SharedRoomClient,
  type SharedRoomClientEvent,
  type SharedRoomConnectionStatus,
} from './sharedRoomClient';
import type { ReplayDescriptor, RoomSnapshot, ScheduledRound, SharedPlaybackPatch } from './sharedRoomProtocol';
import type { SponsorState } from './sponsorStore';
import { getParticipantNames, normalizeParticipantNames } from './utils/participants';
import { readLocalStorage, writeLocalStorage } from './utils/storage';

const NAMES_STORAGE_KEY = 'mbr_names';
const RENDER_SCALE_STORAGE_KEY = 'mbr_render_scale';
const DEFAULT_NAMES = '수박*2,키위*2,귤*2';

function useRouletteReady(roulette: Roulette): boolean {
  const [ready, setReady] = useState(roulette.isReady);

  useEffect(() => {
    if (roulette.isReady) {
      setReady(true);
      return;
    }

    let timer: number | undefined;
    const check = () => {
      if (roulette.isReady) {
        setReady(true);
        return;
      }
      timer = window.setTimeout(check, 100);
    };
    check();

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [roulette]);

  return ready;
}

function initialNames(): string {
  const namesFromUrl = new URLSearchParams(window.location.search).get('names');
  const savedNames = readLocalStorage(NAMES_STORAGE_KEY);
  if (namesFromUrl) return namesFromUrl.replace(/,/g, '\n');
  return savedNames ?? DEFAULT_NAMES;
}

function sameReplayIdentity(left: ReplayDescriptor, right: ReplayDescriptor): boolean {
  return (
    left.version === right.version &&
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
  const toastRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (toastRef.current) translateElement(toastRef.current);
  }, []);
  return (
    <div ref={toastRef} className="toast">
      {message}
    </div>
  );
}

export function App({ roulette }: { roulette: Roulette }) {
  const ready = useRouletteReady(roulette);
  const initialRoomCode = getRoomCodeFromLocation();
  const [roomRouteActive, setRoomRouteActive] = useState(initialRoomCode !== null);
  const [sharedClient, setSharedClient] = useState<SharedRoomClient | null>(() =>
    initialRoomCode ? SharedRoomClient.forGuest(initialRoomCode) : SharedRoomClient.restoreHost()
  );
  const [guestSessionState, setGuestSessionState] = useState<SharedRoomGuestSessionState>(() => {
    if (sharedClient?.role !== 'guest') return 'joined';
    return sharedClient.currentParticipantId ? 'restoring' : 'error';
  });
  const [sharedSnapshot, setSharedSnapshot] = useState<RoomSnapshot | null>(
    () => sharedClient?.currentSnapshot ?? null
  );
  const [sharedConnectionStatus, setSharedConnectionStatus] = useState<SharedRoomConnectionStatus>(
    sharedClient?.status ?? 'idle'
  );
  const [sharedError, setSharedError] = useState<string | null>(null);
  const [sharedCreating, setSharedCreating] = useState(false);
  const [sharedRound, setSharedRound] = useState<ScheduledRound | null>(null);
  const [, setSharedPreparedToken] = useState<string | null>(null);
  const [sharedPreparing, setSharedPreparing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const initializedRef = useRef(false);
  const [names, setNames] = useState(initialNames);
  const [settingsHidden, setSettingsHidden] = useState(false);
  const [collapsed, setCollapsed] = useState(true);
  const [winnerType, setWinnerType] = useState<WinnerType>('first');
  const [rank, setRank] = useState('1');
  const [rangeStart, setRangeStart] = useState('1');
  const [rangeEnd, setRangeEnd] = useState('3');
  const [mapIndex, setMapIndex] = useState(0);
  const [renderScale, setRenderScale] = useState(roulette.getRenderScale());
  const [autoRecording, setAutoRecording] = useState(roulette.getAutoRecording());
  const [useSkills, setUseSkills] = useState(roulette.getSkillsEnabled());
  const [darkMode, setDarkMode] = useState(roulette.getTheme() === 'dark');
  const [sponsorState, setSponsorState] = useState<SponsorState | null>(null);
  const [fairnessState, setFairnessState] = useState<FairnessState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [toastId, setToastId] = useState(0);
  const toastTimer = useRef<number | null>(null);
  const settingsTimer = useRef<number | null>(null);
  const localNamesBeforeSharedRoom = useRef<string[] | null>(null);
  const appliedSharedRosterKeyRef = useRef<string | null>(null);
  const reportedSharedRounds = useRef(new Set<string>());
  const sharedPreparedTokenRef = useRef<string | null>(null);
  const sharedStartInFlightRef = useRef(false);
  const sharedStartRequestRef = useRef(0);
  const guestResultRef = useRef<{ roundId: string; winners: string[] } | null>(null);
  const guestPreparedRoundRef = useRef<string | null>(null);
  const guestStartedRoundRef = useRef<string | null>(null);
  const guestCatchUpRef = useRef<{
    roundId: string;
    requestId: string;
    state: 'requested' | 'running' | 'started' | 'failed';
  } | null>(null);
  const sharedPlaybackRoundRef = useRef<string | null>(null);
  const sharedPlaybackSequenceRef = useRef(-1);
  const [guestPlaybackRoundId, setGuestPlaybackRoundId] = useState<string | null>(null);
  const guestMode = sharedClient?.role === 'guest' || roomRouteActive;
  const sharedControlsLocked =
    sharedPreparing || sharedRound?.status === 'scheduled' || sharedRound?.status === 'running';

  const requestLateJoinCatchUp = useCallback(
    (round: ScheduledRound | undefined) => {
      if (
        !ready ||
        sharedClient?.role !== 'guest' ||
        !round ||
        round.status !== 'running' ||
        guestStartedRoundRef.current === round.roundId ||
        guestPreparedRoundRef.current === round.roundId
      ) {
        return;
      }
      if (guestCatchUpRef.current?.roundId === round.roundId) return;

      const requestId = sharedClient.requestPhysicsTickSync(round.roundId);
      guestCatchUpRef.current = {
        roundId: round.roundId,
        requestId: requestId ?? '',
        state: requestId ? 'requested' : 'failed',
      };
      if (requestId) {
        setGuestSessionState('catching-up');
        setSharedError(null);
      }
    },
    [ready, sharedClient]
  );

  useEffect(() => {
    if (rootRef.current) translateTree(rootRef.current);
  });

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

  const refreshFairness = useCallback(async () => {
    if (guestMode) return;
    try {
      setFairnessState(await roulette.getFairnessState());
    } catch (error) {
      console.warn('Fairness controls unavailable', error);
    }
  }, [guestMode, roulette]);

  const applySharedRoster = useCallback(
    (snapshot: RoomSnapshot, force = false) => {
      if (!sharedClient || sharedClient.role !== 'host') return;
      // A finished round still owns its visible physics/effects. Apply the
      // latest room roster only while the local session is actually ready;
      // handleSharedStart applies the pending roster immediately before the
      // next preparation.
      if (roulette.roundState !== 'ready' && !force) return;
      const participantNames = snapshot.participants.map((participant) => participant.displayName);
      const rosterKey = snapshot.participants
        .map((participant) => `${participant.participantId}:${participant.order}:${participant.displayName}`)
        .join('\u0000');
      if (!force && appliedSharedRosterKeyRef.current === rosterKey) return;
      appliedSharedRosterKeyRef.current = rosterKey;
      setNames(participantNames.join('\n'));
      roulette.setMarbles(participantNames);
      writeLocalStorage(NAMES_STORAGE_KEY, participantNames.join(','));
    },
    [roulette, sharedClient]
  );

  const restoreLocalNamesIfSafe = useCallback(
    (allowFinished = false, allowWhileHosting = false): boolean => {
      const restore = localNamesBeforeSharedRoom.current;
      const state = roulette.roundState;
      if (sharedClient?.role === 'host' && !allowWhileHosting) return false;
      if (!restore || (state !== 'ready' && (!allowFinished || state !== 'finished'))) return false;
      localNamesBeforeSharedRoom.current = null;
      setNames(restore.join('\n'));
      roulette.setMarbles(restore);
      writeLocalStorage(NAMES_STORAGE_KEY, restore.join(','));
      return true;
    },
    [roulette, sharedClient]
  );

  useEffect(() => {
    if (!sharedClient) return;
    const cancelLocalPreparation = (reason: string) => {
      sharedStartRequestRef.current += 1;
      setSettingsHidden(false);
      const token = sharedPreparedTokenRef.current;
      if (!token) return;
      sharedPreparedTokenRef.current = null;
      void roulette.cancelPreparedRound(token, reason);
      setSharedPreparedToken(null);
    };
    const onRoom = (event: Event) => {
      const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
      switch (detail.type) {
        case 'connection':
          setSharedConnectionStatus(detail.status);
          break;
        case 'snapshot':
          setSharedSnapshot(detail.snapshot);
          setSharedRound(detail.snapshot.scheduledRound ?? null);
          if (sharedClient.role === 'host') applySharedRoster(detail.snapshot);
          else requestLateJoinCatchUp(detail.snapshot.scheduledRound);
          if (detail.snapshot.status !== 'open' || detail.snapshot.scheduledRound?.status === 'cancelled') {
            cancelLocalPreparation('The shared round is no longer active');
            setSharedRound(null);
            sharedStartInFlightRef.current = false;
            setSharedPreparing(false);
            setSettingsHidden(false);
          }
          break;
        case 'joined':
          if (sharedClient.role === 'guest') setGuestSessionState('joined');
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
            if (sharedClient.role === 'host' && sharedPreparedTokenRef.current) {
              const token = sharedPreparedTokenRef.current;
              if (!roulette.activatePreparedRound(token)) {
                setSharedError('The shared round could not be activated');
                void roulette.cancelPreparedRound(token, 'Shared round activation failed');
              }
              sharedPreparedTokenRef.current = null;
              setSharedPreparedToken(null);
              sharedStartInFlightRef.current = false;
              setSharedPreparing(false);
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
              const latestRound = sharedClient.currentSnapshot?.scheduledRound;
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
          setSharedPreparedToken(null);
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
          setSharedPreparedToken(null);
          sharedStartInFlightRef.current = false;
          setSharedPreparing(false);
          setSharedError(detail.reason);
          setSettingsHidden(false);
          break;
        case 'error':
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
      setSharedRound(sharedClient.currentSnapshot.scheduledRound ?? null);
      if (sharedClient.role === 'host') applySharedRoster(sharedClient.currentSnapshot);
      else requestLateJoinCatchUp(sharedClient.currentSnapshot.scheduledRound);
    }
    if (sharedClient.status === 'idle') {
      if (sharedClient.role === 'host') {
        void sharedClient
          .connect()
          .then(() => {
            const restoredRound = sharedClient.currentSnapshot?.scheduledRound;
            if (restoredRound?.status === 'running' && sharedPreparedTokenRef.current) {
              const token = sharedPreparedTokenRef.current;
              if (roulette.activatePreparedRound(token)) {
                sharedPreparedTokenRef.current = null;
                setSharedPreparedToken(null);
                sharedStartInFlightRef.current = false;
                setSharedPreparing(false);
              } else {
                sharedClient.cancelRound(restoredRound.roundId);
                setSharedError('The previous shared round was cancelled after reconnect.');
              }
            } else if (
              restoredRound &&
              (restoredRound.status === 'scheduled' || restoredRound.status === 'running') &&
              !sharedPreparedTokenRef.current
            ) {
              sharedClient.cancelRound(restoredRound.roundId);
              setSharedError('The previous shared round was cancelled after reconnect.');
            }
          })
          .catch((error) => {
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
  }, [applySharedRoster, requestLateJoinCatchUp, roulette, sharedClient, showToast]);

  useEffect(() => {
    if (!ready || sharedClient?.role !== 'guest') return;
    requestLateJoinCatchUp(sharedClient.currentSnapshot?.scheduledRound ?? undefined);
  }, [ready, requestLateJoinCatchUp, sharedClient]);

  const applyWinnerSetting = useCallback(
    (nextType: WinnerType = winnerType, edited?: EditedRange, fairnessPrecomputeDelay?: number) => {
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
          start = Number.parseInt(rangeStart, 10) || 1;
          end = Number.parseInt(rangeEnd, 10) || 1;
          if (end < start) {
            if (edited === 'end') start = end;
            else end = start;
          }
          break;
        case 'custom':
          start = end = Number.parseInt(rank, 10) || 1;
          break;
      }

      if (!roulette.setWinnerRange(start - 1, end - 1, fairnessPrecomputeDelay)) {
        const currentRange = roulette.getWinnerRange();
        setWinnerType('custom');
        setRank(String(currentRange.start + 1));
        return;
      }
      const clipped: WinnerRange = roulette.getWinnerRange();
      if (nextType === 'multi') {
        setRangeStart(String(clipped.start + 1));
        setRangeEnd(String(clipped.end + 1));
      } else {
        setRank(String(clipped.start + 1));
      }
    },
    [rangeEnd, rangeStart, rank, roulette, winnerType]
  );

  const getReady = useCallback(
    (value: string, fairnessPrecomputeDelay = 150) => {
      const participantNames = getParticipantNames(value);
      roulette.batchFairnessUpdates(() => {
        roulette.setMarbles(participantNames, fairnessPrecomputeDelay);
        writeLocalStorage(NAMES_STORAGE_KEY, participantNames.join(','));
        applyWinnerSetting(undefined, undefined, fairnessPrecomputeDelay);
      });
      void refreshFairness();
    },
    [applyWinnerSetting, refreshFairness, roulette]
  );

  useEffect(() => {
    if (!ready || guestMode || initializedRef.current) return;
    initializedRef.current = true;

    const value = initialNames();
    setNames(value);
    roulette.setAutoRecording(false);
    roulette.setTheme('dark');
    const participantNames = getParticipantNames(value);
    roulette.setMarbles(participantNames);
    writeLocalStorage(NAMES_STORAGE_KEY, participantNames.join(','));
    roulette.setWinnerRange(0, 0);
    void refreshSponsors();
    void refreshFairness();
  }, [guestMode, ready, refreshFairness, refreshSponsors, roulette]);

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
      if (sharedClient?.role === 'host' && round && !reportedSharedRounds.current.has(round.roundId)) {
        reportedSharedRounds.current.add(round.roundId);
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
    setWinnerType(type);
    applyWinnerSetting(type);
  };

  const handleRangeChange = (field: EditedRange, value: string) => {
    if (field === 'start') setRangeStart(value);
    else setRangeEnd(value);
  };

  const handleRangeBlur = (field: EditedRange) => {
    if (winnerType === 'multi') applyWinnerSetting('multi', field);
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
    const name = window.prompt('New fairness profile name', 'New profile');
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
    const name = window.prompt('Rename fairness profile', profile.name);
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
    const name = window.prompt('Duplicate fairness profile', `${profile.name} copy`);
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
    const nextName = window.prompt('Rename fairness participant', currentName);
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
    if (!window.confirm('Void this fairness draw?')) return;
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
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness data could not be exported');
    }
  };

  const handleFairnessImport = async (value: string) => {
    if (!window.confirm('Import this fairness data as a new profile?')) return;
    try {
      await roulette.importFairnessData(value);
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness data could not be imported');
    }
  };

  const handleFairnessDelete = async () => {
    if (!window.confirm('Delete fairness history for this profile?')) return;
    try {
      await roulette.deleteFairnessData();
      await refreshFairness();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Fairness history could not be deleted');
    }
  };

  const handleCreateSharedRoom = async () => {
    if (sharedCreating || sharedClient?.role === 'host' || roulette.roundState === 'running') return;
    setSharedCreating(true);
    setSharedError(null);
    appliedSharedRosterKeyRef.current = null;
    localNamesBeforeSharedRoom.current = getParticipantNames(names);
    try {
      const client = await SharedRoomClient.createHost();
      setSharedClient(client);
      setSharedSnapshot(client.currentSnapshot);
      setSharedConnectionStatus(client.status);
      setSharedError(null);
    } catch (error) {
      localNamesBeforeSharedRoom.current = null;
      setSharedError(error instanceof Error ? error.message : 'Shared room could not be created');
    } finally {
      setSharedCreating(false);
    }
  };

  const handleStopSharedRoom = () => {
    if (!sharedClient || sharedClient.role !== 'host') return;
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
    setSharedClient(null);
    setRoomRouteActive(false);
    setSharedSnapshot(null);
    setSharedRound(null);
    setSharedPreparedToken(null);
    sharedStartInFlightRef.current = false;
    setSharedPreparing(false);
    setSharedCreating(false);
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
        () => restoreLocalNamesIfSafe(false, true),
        () => undefined
      );
    } else {
      restoreLocalNamesIfSafe(false, true);
    }
  };

  const handleJoinRoomByCode = (roomCode: string) => {
    window.location.assign(createRoomJoinUrl(roomCode));
  };

  const handleLeaveSharedRoom = () => {
    const roomCode = sharedClient?.role === 'guest' ? sharedClient.roomCode : null;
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
    if (sharedSnapshot) applySharedRoster(sharedSnapshot, true);
    setSharedPreparing(true);
    let preparedToken: string | null = null;
    try {
      const prepared = await roulette.prepareRoundForSharedStart();
      if (!prepared) throw new Error('The shared round could not be prepared');
      preparedToken = prepared.token;
      if (sharedStartRequestRef.current !== requestId || !sharedStartInFlightRef.current) {
        await roulette.cancelPreparedRound(prepared.token, 'Shared room stopped');
        setSettingsHidden(false);
        return;
      }
      sharedPreparedTokenRef.current = prepared.token;
      setSharedPreparedToken(prepared.token);
      const round = await sharedClient.scheduleRound(prepared.replay, roulette.getPlaybackState());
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
      setSharedPreparedToken(null);
      sharedStartInFlightRef.current = false;
      setSharedPreparing(false);
      setSettingsHidden(false);
      setSharedError(error instanceof Error ? error.message : 'Shared round could not be scheduled');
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
        const token = sharedPreparedTokenRef.current;
        if (token) {
          if (!roulette.activatePreparedRound(token)) {
            setSharedError('The shared round could not be activated');
            void roulette.cancelPreparedRound(token, 'Shared round activation failed');
          }
          sharedPreparedTokenRef.current = null;
          setSharedPreparedToken(null);
        }
        sharedStartInFlightRef.current = false;
        setSharedPreparing(false);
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
  }, [ready, roulette, sharedClient, sharedRound?.roundId, sharedRound?.startAt]);

  const maps = roulette.getMaps();
  const onStart = () => {
    if (!sharedClient && (roulette.roundState === 'ready' || roulette.roundState === 'finished')) {
      restoreLocalNamesIfSafe(roulette.roundState === 'finished');
    }
    if (!ready || (roulette.roundState !== 'ready' && roulette.roundState !== 'finished') || roulette.getCount() === 0)
      return;
    if (sharedClient?.role === 'host') {
      void handleSharedStart();
      return;
    }
    setSettingsHidden(true);
    void Promise.resolve(roulette.start()).catch((error) => {
      showToast(error instanceof Error ? error.message : 'The roulette could not start');
    });
  };

  const activeSharedRoundId = sharedRound?.roundId ?? null;

  return (
    <div ref={rootRef}>
      <h1 className="sr-only">Marble Roulette - 랜덤 추첨기</h1>
      {!guestMode ? (
        <div id="settings" className={`settings${settingsHidden ? ' hide' : ''}`}>
          <SettingsPanel
            collapsed={collapsed}
            onToggle={() => setCollapsed((value) => !value)}
            generalSettings={{
              disabled: sharedControlsLocked,
              maps,
              mapIndex,
              onMapChange: (index) => {
                if (!ready || !Number.isSafeInteger(index)) return;
                roulette.setMap(index);
                setMapIndex(index);
              },
              renderScale,
              onRenderScaleChange: (value) => {
                writeLocalStorage(RENDER_SCALE_STORAGE_KEY, String(value));
                roulette.setRenderScale(value);
                setRenderScale(value);
              },
              autoRecording,
              onAutoRecordingChange: (value) => {
                roulette.setAutoRecording(value);
                setAutoRecording(value);
              },
              useSkills,
              onSkillsChange: (value) => {
                roulette.setSkillsEnabled(value);
                setUseSkills(value);
              },
              darkMode,
              onDarkModeChange: (value) => {
                roulette.setTheme(value ? 'dark' : 'light');
                document.documentElement.classList.toggle('light', !value);
                setDarkMode(value);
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
                },
                onRangeChange: handleRangeChange,
                onRangeBlur: handleRangeBlur,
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
              disabled: sharedCreating || (!sharedClient && roulette.roundState === 'running'),
              active: sharedClient?.role === 'host',
              creating: sharedCreating,
              roomCode: sharedClient?.role === 'host' ? sharedClient.roomCode : null,
              connectionStatus: sharedConnectionStatus,
              participantCount: sharedSnapshot?.participants.length ?? 0,
              error: sharedError,
              onEnabled: (enabled) => {
                if (enabled) void handleCreateSharedRoom();
                else handleStopSharedRoom();
              },
              onJoinRoom: handleJoinRoomByCode,
            }}
          />
          <ParticipantInput
            value={names}
            readOnly={sharedClient?.role === 'host'}
            startDisabled={sharedControlsLocked}
            onChange={(value) => {
              if (sharedClient?.role === 'host') return;
              setNames(value);
              if (ready && !roulette.getFairnessEnabled()) getReady(value);
            }}
            onBlur={() => {
              const normalized = normalizeParticipantNames(getParticipantNames(names));
              if (names !== normalized.join(',')) {
                setNames(normalized.join(','));
                if (ready) getReady(normalized.join(','));
              } else if (ready && roulette.getFairnessEnabled()) {
                getReady(names);
              }
            }}
            onShuffle={() => {
              if (sharedClient?.role === 'host') return;
              if (ready) getReady(names, 0);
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
        <span className="copyright-owner">
          &copy; 2026 <a href="https://github.com/dltkddnr04">dltkddnr04</a>
        </span>
        <span className="copyright-attribution">
          {' / Based on '}
          <a href="https://lazygyu.github.io/roulette">Marble Roulette</a> by{' '}
          <a href="https://github.com/lazygyu">LazyGyu</a>
        </span>
      </div>
      {toast ? <Toast key={`${toastId}-${toast}`} message={toast} /> : null}
    </div>
  );
}
