import type { SharedRoomClient, SharedRoomClientEvent } from '../sharedRoomClient';
import { hasRoomSource } from '../sharedRoomProtocol';
import type { StreamNotice, StreamSettings } from './control';
import { LoginFailure, login } from './login';
import { type Platform, platformIds, platforms } from './platforms';
import { type BroadcastPreferences, readBroadcastPreferences, saveBroadcastPreferences } from './preferences';
import { forgetPlatform, onPlatformDisconnect, platformStatus, rememberBadge } from './remembered';
import { active, type SessionStatus } from './session';

type Connection = {
  status: SessionStatus;
  saved?: boolean;
  saving?: boolean;
  forgetting?: boolean;
  storageError?: 'save' | 'forget';
};
interface HostState {
  available: readonly Platform[] | null;
  connections: Record<Platform, Connection>;
  rules: BroadcastPreferences;
  setup: boolean;
  activation: 'idle' | 'checking' | 'waiting' | 'ready';
  limited: number;
  failed: boolean;
}

function initial(): HostState {
  const connections = {} as HostState['connections'];
  for (const id of platformIds) connections[id] = { status: 'idle' };
  return {
    setup: false,
    activation: 'idle',
    available: null,
    connections,
    rules: readBroadcastPreferences(),
    limited: 0,
    failed: false,
  };
}

type Link = {
  receiver?: import('./receiver').Receiver;
  epoch?: string;
  refresh?: ReturnType<typeof setTimeout>;
  pending?: import('./directProtocol').DirectPacket[];
  send?: (packet: import('./directProtocol').DirectPacket) => void;
  receiverReady?: boolean;
  probeSerial?: number;
  probeTimeout?: ReturnType<typeof setTimeout>;
  lastSyncAt?: number;
  id: string;
  controller: AbortController;
  acknowledged: boolean;
  restored?: boolean;
  everLive?: boolean;
  pendingSync?: 'configure' | 'resume';
  attemptedSave?: boolean;
  timeout?: ReturnType<typeof setTimeout>;
};

/** The authenticated tab owns receivers independently of the settings panel. */
export class BroadcastHost {
  private state = initial();
  private readonly listeners = new Set<() => void>();
  private readonly links = new Map<Platform, Link>();
  private readonly pendingStops = new Map<Platform, string>();
  private readonly lifetime = new AbortController();
  private readonly saving = new Map<Platform, Promise<void>>();
  private readonly revisions = new Map<Platform, number>();
  private statusCheck?: AbortController;
  private statusWork?: Promise<void>;
  private activation = 0;
  private watching = false;
  private visibilitySerial = 0;
  private pageHidden = false;
  private frozen = false;
  private hidden = false;

  constructor(
    private readonly room: SharedRoomClient,
    private notifications = true
  ) {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    this.hidden = document.visibilityState === 'hidden';
    const options = { signal: this.lifetime.signal };
    document.addEventListener('visibilitychange', this.visibilityChanged, options);
    document.addEventListener('freeze', this.freeze, options);
    document.addEventListener('resume', this.resume, options);
    window.addEventListener('pagehide', this.pagehide, options);
    window.addEventListener('pageshow', this.pageshow, options);
  }

  private readonly visibilityChanged = () => {
    const hidden =
      this.pageHidden || this.frozen || (typeof document !== 'undefined' && document.visibilityState === 'hidden');
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    for (const link of this.links.values()) this.publishVisibility(link);
  };
  private readonly pagehide = () => {
    this.pageHidden = true;
    this.visibilityChanged();
  };
  private readonly pageshow = () => {
    this.pageHidden = false;
    this.visibilityChanged();
  };
  private readonly freeze = () => {
    this.frozen = true;
    this.visibilityChanged();
  };
  private readonly resume = () => {
    this.frozen = false;
    this.visibilityChanged();
  };

  private publishVisibility(link: Link) {
    if (!link.receiverReady || !link.send || !link.receiver) return;
    clearTimeout(link.probeTimeout);
    link.probeSerial = undefined;
    const serial = ++this.visibilitySerial;
    link.send({ op: 'visibility', serial, hidden: this.hidden });
    if (this.hidden) return;
    link.probeSerial = serial;
    link.receiver.probe(serial);
    link.probeTimeout = setTimeout(() => {
      if (link.probeSerial !== serial || this.hidden) return;
      link.probeSerial = undefined;
      link.receiver?.close();
      link.send?.({ op: 'error', reason: 'network' });
    }, 50000);
  }

  setNotifications(enabled: boolean) {
    if (this.notifications === enabled) return;
    this.notifications = enabled;
    if (!hasRoomSource(this.room.currentSnapshot?.mode, 'broadcast')) return;
    for (const [source, link] of this.links) this.sync(source, link, 'configure');
  }

  readonly snapshot = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(delta: Partial<HostState>) {
    if (this.lifetime.signal.aborted) return;
    this.state = { ...this.state, ...delta };
    for (const notify of this.listeners) notify();
  }
  private change(id: Platform, delta: Partial<Connection>) {
    this.update({ connections: { ...this.state.connections, [id]: { ...this.state.connections[id], ...delta } } });
  }
  private invalidateStatus(source: Platform) {
    this.revisions.set(source, (this.revisions.get(source) ?? 0) + 1);
  }
  private watchDisconnects() {
    if (this.watching) return;
    this.watching = true;
    onPlatformDisconnect(this.lifetime.signal, (source) => {
      this.invalidateStatus(source);
      const connection = this.state.connections[source];
      if (connection.forgetting || !connection.saved) return;
      this.drop(source);
      this.change(source, { saved: false, storageError: undefined });
    });
  }
  checkAvailable(refresh = false): Promise<void> {
    this.watchDisconnects();
    if (this.lifetime.signal.aborted || (!refresh && this.state.available)) return Promise.resolve();
    if (!refresh && this.statusWork) return this.statusWork;
    this.statusCheck?.abort();
    const check = new AbortController();
    this.statusCheck = check;
    const revisions = new Map(this.revisions);
    const work = this.loadStatus(check, revisions).finally(() => {
      if (this.statusCheck === check) {
        this.statusCheck = undefined;
        this.statusWork = undefined;
      }
    });
    this.statusWork = work;
    return work;
  }

  private async loadStatus(check: AbortController, revisions: Map<Platform, number>) {
    const current = (source: Platform) =>
      revisions.get(source) === this.revisions.get(source) && !this.state.connections[source].forgetting;
    try {
      const { available, saved } = await platformStatus(AbortSignal.any([this.lifetime.signal, check.signal]), current);
      if (check.signal.aborted || this.lifetime.signal.aborted) return;
      const connections = { ...this.state.connections };
      for (const source of platformIds) {
        if (!this.links.has(source) && current(source))
          connections[source] = { ...connections[source], saved: saved.includes(source) };
      }
      this.update({ available, connections });
    } catch {
      /* Login is still available if checking provider availability fails. */
    }
  }

  // Only the user's switch starts restoration. Mounting settings, reconnecting
  // to a room or visiting a shared page must never start a provider session.
  async activate() {
    if (this.lifetime.signal.aborted || this.state.activation === 'checking') return;
    const turn = ++this.activation;
    this.room.addEventListener('room', this.onRoom);
    this.update({ activation: 'checking', setup: false });
    // Preferences may have changed while the provider sockets were paused.
    for (const [source, link] of this.links) this.sync(source, link, 'configure');
    await this.checkAvailable(true);
    // A newer check may have superseded ours while the switch was pending.
    while (this.statusWork) await this.statusWork;
    if (turn !== this.activation || this.lifetime.signal.aborted) return;
    if (this.room.status !== 'connected' || !hasRoomSource(this.room.currentSnapshot?.mode, 'broadcast')) {
      this.update({ activation: this.room.status === 'reconnecting' ? 'waiting' : 'idle' });
      return;
    }
    for (const source of platformIds) {
      const connection = this.state.connections[source];
      if (
        !connection.saved ||
        connection.forgetting ||
        this.links.has(source) ||
        !this.state.available?.includes(source)
      )
        continue;
      this.connect(source, '', true);
    }
    this.update({ activation: 'ready', setup: !this.hasSessions() });
  }

  closeSetup() {
    this.update({ setup: false });
  }

  private remember(source: Platform, link: Link) {
    link.attemptedSave = true;
    this.change(source, { saving: true });
    // Cookie updates are ordered per platform. A late previous response
    // must not replace the new secret or remove its pending logout barrier.
    const previous = this.saving.get(source);
    const save = async () => {
      if (previous) await previous;
      if (this.links.get(source) !== link || this.lifetime.signal.aborted) return;
      let saved = false;
      try {
        const response = await this.room.streamRequest(
          source,
          'remember',
          { id: link.id },
          AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10000)])
        );
        saved = response.ok;
      } catch {
        // Keep the current live link usable if its remembered login failed.
      }
      if (saved && !this.lifetime.signal.aborted && !this.state.connections[source].forgetting) {
        this.invalidateStatus(source);
        rememberBadge(source);
      }
      if (this.links.get(source) === link) {
        this.change(source, { saved, saving: false, storageError: saved ? undefined : 'save' });
      }
    };
    const operation = save().finally(() => {
      if (this.saving.get(source) === operation) this.saving.delete(source);
    });
    this.saving.set(source, operation);
  }

  private onSnapshot(snapshot: Extract<SharedRoomClientEvent, { type: 'snapshot' }>['snapshot']) {
    if (!hasRoomSource(snapshot.mode, 'broadcast')) {
      this.activation++;
      if (this.state.setup || this.state.activation !== 'idle') this.update({ setup: false, activation: 'idle' });
      for (const [source, link] of this.links) {
        // An unfinished authorization is not a login we can resume.
        if (this.state.connections[source].status === 'authorizing') this.drop(source);
        else {
          this.closeReceiver(link);
          if (link.acknowledged) clearTimeout(link.timeout);
        }
      }
    }
  }

  private closeReceiver(link: Link) {
    clearTimeout(link.refresh);
    clearTimeout(link.probeTimeout);
    link.probeSerial = undefined;
    link.receiverReady = false;
    link.lastSyncAt = undefined;
    link.send = undefined;
    link.receiver?.close();
    link.receiver = undefined;
    link.epoch = undefined;
    link.pending = undefined;
  }
  private async direct(detail: import('./directProtocol').DirectNotice) {
    const { source, id, epoch } = detail;
    const link = this.links.get(source);
    if (!link || link.id !== id || !hasRoomSource(this.room.currentSnapshot?.mode, 'broadcast')) return;
    if (detail.op === 'result') {
      if (link.epoch === epoch) link.receiver?.result(detail);
      return;
    }
    this.closeReceiver(link);
    link.epoch = epoch;
    const send = (packet: import('./directProtocol').DirectPacket) => {
      if (link.epoch !== epoch || link.controller.signal.aborted) return;
      if (!this.room.controlStream({ type: 'host.broadcast', action: 'direct', source, id, epoch, packet })) {
        const pending = (link.pending ??= []);
        if (pending.length < 256) pending.push(packet);
        else this.update({ failed: true });
      }
    };
    try {
      const { Receiver } = await import('./receiver');
      if (link.epoch !== epoch || link.controller.signal.aborted) return;
      link.send = send;
      link.receiver = new Receiver(source, this.settings(source), (packet) => {
        if (link.epoch !== epoch) return;
        if (packet.op === 'healthy') {
          if (packet.serial !== link.probeSerial) return;
          clearTimeout(link.probeTimeout);
          link.probeSerial = undefined;
        }
        send(packet);
        if (packet.op === 'ready') {
          link.receiverReady = true;
          link.lastSyncAt = Date.now();
          this.publishVisibility(link);
        }
      });
      if (detail.refreshAfter)
        link.refresh = setTimeout(() => send({ op: 'error', reason: 'auth' }), detail.refreshAfter);
    } catch {
      send({ op: 'error', reason: 'unavailable' });
    }
  }

  private onStatus(detail: Extract<StreamNotice, { type: 'broadcast.status' }>) {
    const link = this.links.get(detail.source);
    if (link?.id !== detail.id) return;
    link.acknowledged = true;
    clearTimeout(link.timeout);
    if (detail.status !== 'live' && detail.status !== 'connecting') this.closeReceiver(link);
    this.status(detail.source, detail.id, detail.status);
    if (detail.status === 'live' && link.epoch && link.pending) {
      for (const packet of link.pending)
        this.room.controlStream({
          type: 'host.broadcast',
          action: 'direct',
          source: detail.source,
          id: detail.id,
          epoch: link.epoch,
          packet,
        });
      link.pending = undefined;
    }
    if (link.pendingSync && active(detail.status)) {
      this.sync(detail.source, link, link.pendingSync);
      link.pendingSync = undefined;
    }
  }

  private onSync(ids: readonly string[], auxiliaryIds?: readonly string[]) {
    for (const [source, link] of this.links) {
      const now = Date.now();
      const stale = link.lastSyncAt !== undefined && now - link.lastSyncAt > 45000;
      const mismatch = auxiliaryIds !== undefined && auxiliaryIds.includes(link.id) !== this.hidden;
      if (stale || (mismatch && link.probeSerial === undefined)) this.publishVisibility(link);
      if (link.receiverReady) link.lastSyncAt = now;
      // Ignore pongs sent before the first server acknowledgement.
      if (link.acknowledged && !ids.includes(link.id))
        this.status(source, link.id, platforms[source].auth === 'oauth' ? 'auth' : 'network');
    }
  }

  private onConnection(status: SharedRoomClient['status']) {
    if (status === 'connected') {
      for (const [source, id] of this.pendingStops) {
        if (this.room.controlStream({ type: 'host.broadcast', action: 'stop', source, id }))
          this.pendingStops.delete(source);
      }
      for (const [source, link] of this.links) {
        this.sync(source, link, 'resume');
        this.publishVisibility(link);
      }
      // Complete only a switch-on that was interrupted during the status check.
      if (this.state.activation === 'waiting' && hasRoomSource(this.room.currentSnapshot?.mode, 'broadcast')) {
        void this.activate();
      }
    } else if (status === 'reconnecting') {
      for (const [source, link] of this.links) {
        if (this.state.connections[source].status === 'authorizing') this.status(source, link.id, 'network');
        else this.change(source, { status: 'retrying' });
      }
    } else if (status === 'closed') this.dispose();
  }

  private readonly onRoom = (event: Event) => {
    const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
    switch (detail.type) {
      case 'snapshot':
        return this.onSnapshot(detail.snapshot);
      case 'broadcast.warning':
        return this.update({
          limited: this.state.limited + detail.limited,
          failed: this.state.failed || detail.failed,
        });
      case 'broadcast.direct':
        return void this.direct(detail);
      case 'broadcast.status':
        return this.onStatus(detail);
      case 'broadcast.sync':
        return this.onSync(detail.ids, detail.auxiliaryIds);
      case 'connection':
        return this.onConnection(detail.status);
    }
  };

  private status(source: Platform, id: string, status: SessionStatus) {
    const link = this.links.get(source);
    if (link?.id !== id) return;
    if (!active(status)) {
      if (this.state.connections[source].status === 'authorizing') this.stop(source, link.id);
      this.links.delete(source);
      link.controller.abort();
    }
    this.change(source, {
      status: status === 'cancelled' ? 'idle' : status,
      ...(!active(status) && { saving: false }),
    });
    if (status === 'live') {
      link.everLive = true;
      if (!link.restored && !link.attemptedSave) this.remember(source, link);
    }
    if (
      !active(status) &&
      link.restored &&
      !link.everLive &&
      !this.hasSessions() &&
      hasRoomSource(this.room.currentSnapshot?.mode, 'broadcast')
    )
      this.update({ setup: true });
  }

  private settings(source: Platform): StreamSettings {
    const { chat, donation, unit } = platforms[source];
    const rules = this.state.rules;
    return {
      chat,
      donation,
      includeVideo: rules.includeVideo === true,
      multiply: rules.multiply,
      cap: rules.cap,
      step: rules.step,
      wonPerUnit: rules.rates[unit],
      commands: rules.commands,
      notifications: this.notifications,
      participation: { chat: chat && rules.chat, donation: donation && rules.donation },
    };
  }
  private sync(source: Platform, link: Link, action: 'configure' | 'resume') {
    if (this.state.connections[source].status === 'authorizing' || this.room.status !== 'connected') return;
    // A restore travels over HTTP. A socket update could arrive before the
    // server creates that link. Flush the latest rules on its first status.
    if (link.restored && !link.acknowledged) {
      link.pendingSync = action;
      return;
    }
    link.receiver?.configure(this.settings(source));
    this.room.controlStream({ type: 'host.broadcast', action, source, id: link.id, settings: this.settings(source) });
  }
  configure(change: Partial<BroadcastPreferences>) {
    const rules = saveBroadcastPreferences({ ...this.state.rules, ...change });
    this.update({ rules });
    for (const [source, link] of this.links) this.sync(source, link, 'configure');
  }
  connect(source: Platform, overlay = '', restore = false) {
    if (this.lifetime.signal.aborted || this.room.status !== 'connected') return;
    this.watchDisconnects();
    this.room.addEventListener('room', this.onRoom);
    if (this.state.connections[source].forgetting) return;
    this.drop(source);
    this.change(source, { storageError: undefined });
    const { chat, donation } = platforms[source];
    if (!chat && !donation) return;
    const id = crypto.randomUUID().replace(/-/g, '');
    const controller = new AbortController();
    const link: Link = { id, controller, acknowledged: false, restored: restore };
    this.links.set(source, link);
    controller.signal.addEventListener(
      'abort',
      () => {
        this.closeReceiver(link);
        clearTimeout(link.timeout);
      },
      { once: true }
    );
    const start = (payload: { ticket: string } | { overlay: string } | null) => {
      if (controller.signal.aborted) return;
      this.change(source, { status: 'connecting' });
      clearTimeout(link.timeout);
      link.timeout = setTimeout(() => {
        if (this.links.get(source) !== link) return;
        this.stop(source, id);
        this.status(source, id, 'network');
      }, 15000);
      if (!payload) {
        const failed = (status: 'network' | 'auth') => {
          if (this.links.get(source) !== link || link.acknowledged) return;
          this.stop(source, id);
          this.status(source, id, status);
        };
        void this.room
          .streamRequest(source, 'restore', { id, settings: this.settings(source) }, controller.signal)
          .then(
            (response) => {
              if (!response.ok) failed(response.status === 401 ? 'auth' : 'network');
            },
            () => failed('network')
          );
        return;
      }
      if (
        !this.room.controlStream({
          type: 'host.broadcast',
          action: 'start',
          source,
          id,
          settings: this.settings(source),
          ...payload,
        })
      ) {
        this.status(source, id, 'network');
      }
    };
    if (restore) return start(null);
    if (platforms[source].auth === 'overlay') {
      if (!overlay.trim() || overlay.length > 1024) return this.status(source, id, 'overlay');
      start({ overlay: overlay.trim() });
      return;
    }
    this.change(source, { status: 'authorizing' });
    link.timeout = setTimeout(() => this.status(source, id, 'auth'), 305000);
    void login(
      source,
      () => this.room.streamRequest(source, 'authorize', { id, chat, donation }, controller.signal),
      controller.signal
    )
      .then((ticket) => start({ ticket }))
      .catch((error) => this.status(source, id, error instanceof LoginFailure ? error.reason : 'network'));
  }
  private stop(source: Platform, id: string) {
    if (!this.room.controlStream({ type: 'host.broadcast', action: 'stop', source, id }))
      this.pendingStops.set(source, id);
  }
  private drop(source: Platform) {
    const link = this.links.get(source);
    if (!link) return;
    this.links.delete(source);
    link.controller.abort();
    this.stop(source, link.id);
    this.change(source, { status: 'idle', saving: false });
  }
  hasSessions() {
    for (const source of this.links.keys()) if (this.state.connections[source].status !== 'authorizing') return true;
    return false;
  }
  async disconnect(source: Platform) {
    const connection = this.state.connections[source];
    if (connection.forgetting) return false;
    this.invalidateStatus(source);
    const saving = this.saving.get(source);
    this.drop(source);
    if (!connection.saved && !saving && !connection.storageError && !this.statusCheck) return true;
    this.change(source, { forgetting: true, storageError: undefined });
    if (saving) await saving;
    const removed = await forgetPlatform(source);
    this.invalidateStatus(source);
    this.change(source, {
      saved: !removed,
      forgetting: false,
      status: 'idle',
      storageError: removed ? undefined : 'forget',
    });
    return removed;
  }
  async disconnectAll() {
    const results = await Promise.all(platformIds.map((source) => this.disconnect(source)));
    return results.every(Boolean);
  }
  clear(expectedRevision: number) {
    if (this.lifetime.signal.aborted || this.room.status !== 'connected') return;
    this.room.changeRoster('clear-broadcast', expectedRevision);
    this.dismiss();
  }
  dismiss() {
    this.update({ limited: 0, failed: false });
  }
  dispose() {
    this.lifetime.abort();
    this.statusCheck?.abort();
    this.room.removeEventListener('room', this.onRoom);
    for (const source of this.links.keys()) this.drop(source);
    this.pendingStops.clear();
    this.listeners.clear();
  }
}
