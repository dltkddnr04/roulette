import { useEffect, useMemo, useRef, useState } from 'react';
import { BroadcastHost } from '../broadcast/host';
import type { SharedRoomGuestSessionState } from '../components/SharedRoomPanel';
import { modeAfterToggle } from '../room/client/sourceState';
import type { Roulette } from '../roulette';
import {
  createRoomJoinUrl,
  getRoomCodeFromLocation,
  SharedRoomClient,
  type SharedRoomClientEvent,
  type SharedRoomConnectionStatus,
} from '../sharedRoomClient';
import { hasRoomSource, type RoomMode, type RoomSnapshot, type RoomSource } from '../sharedRoomProtocol';
import { useStableEvent } from './useStableEvent';

type Inputs = {
  roulette: Roulette;
  notifications: () => boolean;
  isLocked: () => boolean;
  onEvent: (detail: SharedRoomClientEvent, client: SharedRoomClient) => void;
  onSync: (client: SharedRoomClient) => void;
  onError: (message: string | null) => void;
  captureNames: () => void;
  forgetNames: () => void;
  restoreNames: () => void;
  releaseGame: (reason: string) => Promise<unknown> | null;
};

function syncPhotos(photos: Roulette['roomPhotos'], client: SharedRoomClient, event: SharedRoomClientEvent) {
  if (event.type === 'room.avatars') {
    const first = event.images[0];
    if (first?.winnerRoundId) {
      const snapshot = client.currentSnapshot;
      const result = snapshot?.lastResult;
      if (
        !result ||
        result.roundId !== first.winnerRoundId ||
        snapshot?.scheduledRound?.roundId !== result.roundId ||
        result.winners.length !== 1 ||
        !snapshot.participants.some(
          (member) => member.participantId === first.participantId && member.displayName === result.winners[0]
        )
      )
        return;
      const [header, encoded] = first.image.split(',');
      try {
        const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        photos.setWinner(first.participantId, new Blob([bytes], { type: header.slice(5, -7) }));
      } catch {
        /* The regular avatar remains available. */
      }
      return;
    }
    const participants = client.currentSnapshot?.participants ?? [];
    photos.accept(participants, event.images, event.nextPage);
  } else if (
    event.type === 'closed' ||
    (event.type === 'error' && (event.code === 'roster_cleared' || event.code === 'sharing_disabled'))
  ) {
    photos.retain([]);
  } else if ('snapshot' in event) {
    if (event.snapshot.scheduledRound?.status !== 'finished' || event.type === 'result') photos.clearWinner();
    photos.retain(event.snapshot.participants);
    if (
      client.role === 'host' &&
      event.type === 'result' &&
      event.result?.winners.length === 1 &&
      event.snapshot.scheduledRound?.status === 'finished' &&
      event.snapshot.scheduledRound.roundId === event.result.roundId
    ) {
      const name = event.result.winners[0];
      const winner = event.snapshot.participants.find((member) => member.displayName === name);
      const source = winner?.source;
      if (winner && (source === 'chzzk' || source === 'twitch' || source === 'soop')) {
        const id = winner.participantId;
        const roundId = event.result.roundId;
        photos.selectWinner(id, async (signal) => {
          const response = await client.streamRequest(source, 'photo', { id, roundId }, signal);
          if (!response.ok) throw new Error('Winner portrait unavailable');
          return response.blob();
        });
      }
    }
  }
}

/** Own the room transport and its broadcast host for the lifetime of this view.
 * Explicit disconnect forgets credentials. Disposal only releases transport. */
export function useRoomSession(input: Inputs) {
  const [initialRoomCode] = useState(getRoomCodeFromLocation);
  const [routeCode, setRouteCode] = useState(initialRoomCode);
  const [roomClient, setRoomClient] = useState(() =>
    initialRoomCode ? SharedRoomClient.forGuest(initialRoomCode) : SharedRoomClient.restoreHost()
  );
  const liveClient = useRef(roomClient);
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(() => roomClient?.currentSnapshot ?? null);
  const [connectionStatus, setConnectionStatus] = useState<SharedRoomConnectionStatus>(roomClient?.status ?? 'idle');
  const [guestSessionState, setGuestSessionState] = useState<SharedRoomGuestSessionState>(() =>
    roomClient?.role === 'guest' ? (roomClient.currentParticipantId ? 'restoring' : 'error') : 'joined'
  );
  const [creating, setCreating] = useState(false);
  const [pendingMode, setPendingMode] = useState<RoomMode | null>(null);
  const [restoredHost, setRestoredHost] = useState(roomClient?.role === 'host');
  const requestedBroadcast = useRef(false);
  const epoch = useRef(0);
  const mounted = useRef(false);
  const creatingRef = useRef(false);
  const getNotifications = useStableEvent(input.notifications);
  const broadcast = useMemo(
    () => (roomClient?.role === 'host' ? new BroadcastHost(roomClient, getNotifications()) : null),
    [roomClient, getNotifications]
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      epoch.current++;
    };
  }, []);

  useEffect(() => () => broadcast?.dispose(), [broadcast]);
  useEffect(() => {
    if (connectionStatus === 'closed') broadcast?.dispose();
  }, [broadcast, connectionStatus]);
  useEffect(() => {
    if (
      requestedBroadcast.current &&
      broadcast &&
      connectionStatus === 'connected' &&
      hasRoomSource(snapshot?.mode, 'broadcast')
    ) {
      requestedBroadcast.current = false;
      void broadcast.activate();
    }
  }, [broadcast, connectionStatus, snapshot?.mode]);

  const photos = input.roulette.isReady ? input.roulette.roomPhotos : null;
  const inputError = useStableEvent(input.onError);
  const receive = useStableEvent((event: Event, client: SharedRoomClient) => {
    if (liveClient.current !== client || event.currentTarget !== client) return;
    const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
    if (detail.type === 'connection') {
      setConnectionStatus(detail.status);
      if (detail.status !== 'connected') setPendingMode(null);
    }
    if ('snapshot' in detail) {
      setSnapshot(detail.snapshot);
      if (detail.type === 'snapshot') setPendingMode((target) => (target === detail.snapshot.mode ? null : target));
    }
    if (detail.type === 'error') setPendingMode(null);
    if (photos) syncPhotos(photos, client, detail);
    input.onEvent(detail, client);
  });

  const sync = useStableEvent(input.onSync);
  useEffect(() => {
    if (!roomClient) return;
    let active = true;
    const listener = (event: Event) => receive(event, roomClient);
    roomClient.addEventListener('room', listener);
    setConnectionStatus(roomClient.status);
    if (roomClient.currentSnapshot) {
      setSnapshot(roomClient.currentSnapshot);
      sync(roomClient);
    }
    if (roomClient.status === 'idle') {
      void roomClient.connect().catch((error) => {
        if (!active || liveClient.current !== roomClient) return;
        if (roomClient.role === 'guest') setGuestSessionState('error');
        inputError(error instanceof Error ? error.message : 'Shared room could not reconnect');
      });
    }
    return () => {
      active = false;
      roomClient.removeEventListener('room', listener);
      roomClient.dispose();
    };
  }, [roomClient, receive, sync, inputError]);

  // Subscribe only once the renderer exists. Photo pages use the same live
  // client check as every other event, including during a room switch.
  useEffect(() => {
    if (!roomClient || !photos) return;
    roomClient.watchAvatars();
    return () => photos.retain([]);
  }, [roomClient, photos]);

  const create = useStableEvent(async (source: RoomSource) => {
    if (creatingRef.current || liveClient.current || input.roulette.roundState === 'running') return;
    const request = ++epoch.current;
    creatingRef.current = true;
    setCreating(true);
    setPendingMode(source);
    input.onError(null);
    input.captureNames();
    try {
      const client = await SharedRoomClient.createHost(source);
      if (!mounted.current || request !== epoch.current) {
        client.closeRoom();
        client.disconnect();
        return;
      }
      liveClient.current = client;
      setRoomClient(client);
      setSnapshot(client.currentSnapshot);
      setConnectionStatus(client.status);
      inputError(null);
    } catch (error) {
      if (!mounted.current || request !== epoch.current) return;
      input.forgetNames();
      inputError(error instanceof Error ? error.message : 'Shared room could not be created');
    } finally {
      if (mounted.current && request === epoch.current) {
        creatingRef.current = false;
        setCreating(false);
        setPendingMode(null);
      }
    }
  });

  const resetView = () => {
    liveClient.current = null;
    setRoomClient(null);
    setRouteCode(null);
    setSnapshot(null);
    creatingRef.current = false;
    setCreating(false);
    setPendingMode(null);
    inputError(null);
  };

  const stop = useStableEvent((standbyHost?: BroadcastHost) => {
    const client = liveClient.current;
    if (!mounted.current || client?.role !== 'host') return;
    if (
      standbyHost &&
      (standbyHost !== broadcast || pendingMode !== null || client.currentSnapshot?.mode !== 'standby')
    )
      return;
    const release = ++epoch.current;
    requestedBroadcast.current = false;
    setRestoredHost(false);
    const cancellation = input.releaseGame('Shared room stopped');
    const round = client.currentSnapshot?.scheduledRound;
    if (round?.status === 'scheduled') client.cancelRound(round.roundId);
    client.closeRoom();
    client.disconnect();
    resetView();
    const restore = () => {
      if (mounted.current && epoch.current === release && !liveClient.current) input.restoreNames();
    };
    if (cancellation) void cancellation.then(restore, () => undefined);
    else restore();
  });

  const toggleSource = useStableEvent((source: RoomSource, enabled: boolean) => {
    if (input.isLocked()) return;
    const client = liveClient.current;
    if (source === 'broadcast') {
      setRestoredHost(false);
      if (restoredHost && enabled && hasRoomSource(client?.currentSnapshot?.mode, source)) {
        void broadcast?.activate();
        return;
      }
      requestedBroadcast.current = enabled;
    }
    if (!client) {
      if (enabled) void create(source);
      return;
    }
    const mode = client.currentSnapshot?.mode;
    if (!mode || client.status !== 'connected') return;
    if (enabled === hasRoomSource(mode, source)) return;
    if (!enabled && mode !== 'both' && !broadcast?.hasSessions()) {
      stop();
      return;
    }
    if (mode === 'standby') {
      if (input.roulette.roundState === 'running') return;
      epoch.current++;
      input.captureNames();
    }
    const target = modeAfterToggle(mode, source, enabled);
    setPendingMode(target);
    inputError(null);
    try {
      client.changeRoster(target);
    } catch {
      setPendingMode(null);
      inputError('Shared room is not connected');
    }
  });

  const leave = useStableEvent(() => {
    const client = liveClient.current;
    const roomCode = client?.role === 'guest' ? client.roomCode : null;
    epoch.current++;
    requestedBroadcast.current = false;
    input.releaseGame('Shared room left');
    client?.leave();
    client?.disconnect();
    resetView();
    if (roomCode) window.location.assign(createRoomJoinUrl(roomCode));
    else window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
  });

  const join = (code: string) => window.location.assign(createRoomJoinUrl(code));
  const standby = snapshot?.mode === 'standby';
  const sharedClient = standby ? null : roomClient;
  return {
    roomClient,
    sharedClient,
    standby,
    snapshot,
    connectionStatus,
    guestSessionState,
    setGuestSessionState,
    routeCode,
    guestMode: sharedClient?.role === 'guest' || routeCode !== null,
    broadcast,
    restoredHost,
    creating,
    pendingMode,
    toggleSource,
    stop,
    leave,
    join,
  };
}
