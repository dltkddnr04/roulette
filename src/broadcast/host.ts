import type { SharedRoomClient, SharedRoomClientEvent } from '../sharedRoomClient';
import { hasRoomSource } from '../sharedRoomProtocol';
import type { StreamSettings } from './control';
import { LoginFailure, login } from './login';
import { isPlatform, type Platform, platformIds, platforms } from './platforms';
import { DEFAULT_COMMANDS, type EntryRules } from './rules';
import { active, type SessionStatus } from './session';

type Connection = { rules: EntryRules; status: SessionStatus };
interface HostState {
  available: readonly Platform[] | null;
  connections: Record<Platform, Connection>;
  commands: string;
  limited: number;
  failed: boolean;
}

function initial(): HostState {
  const connections = {} as HostState['connections'];
  for (const id of platformIds) {
    const { chat, donation, step } = platforms[id];
    connections[id] = { status: 'idle', rules: { chat, donation, multiply: false, step, cap: 100 } };
  }
  return { available: null, connections, commands: DEFAULT_COMMANDS, limited: 0, failed: false };
}

type Link = { id: string; controller: AbortController; acknowledged: boolean; timeout?: ReturnType<typeof setTimeout> };

/** A host sends control messages only. Credentials, sockets and event parsing
 * belong to the room server, independently of this panel's visibility. */
export class BroadcastHost {
  private state = initial();
  private readonly listeners = new Set<() => void>();
  private readonly links = new Map<Platform, Link>();
  private readonly pendingStops = new Map<Platform, string>();
  private readonly lifetime = new AbortController();

  constructor(private readonly room: SharedRoomClient) {}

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
  async checkAvailable() {
    if (this.state.available) return;
    try {
      const response = await fetch('/api/broadcast/platforms', { cache: 'no-store', signal: this.lifetime.signal });
      if (response.ok) {
        const { available } = await response.json();
        if (Array.isArray(available)) this.update({ available: available.filter(isPlatform) });
      }
    } catch {
      /* Authorization will display any connection failure. */
    }
  }

  private readonly onRoom = (event: Event) => {
    const detail = (event as CustomEvent<SharedRoomClientEvent>).detail;
    if (detail.type === 'snapshot' && !hasRoomSource(detail.snapshot.mode, 'broadcast')) {
      for (const [source, link] of this.links) {
        // An unfinished authorization is not a login we can resume.
        if (this.state.connections[source].status === 'authorizing') this.disconnect(source);
        else if (link.acknowledged) clearTimeout(link.timeout);
      }
    } else if (detail.type === 'broadcast.warning') {
      this.update({ limited: this.state.limited + detail.limited, failed: this.state.failed || detail.failed });
    } else if (detail.type === 'broadcast.status') {
      const link = this.links.get(detail.source);
      if (link?.id === detail.id) {
        link.acknowledged = true;
        clearTimeout(link.timeout);
        this.status(detail.source, detail.id, detail.status);
      }
    } else if (detail.type === 'broadcast.sync') {
      for (const [source, link] of this.links) {
        // Ignore pongs sent before the first server acknowledgement.
        if (link.acknowledged && !detail.ids.includes(link.id))
          this.status(source, link.id, platforms[source].auth === 'oauth' ? 'auth' : 'network');
      }
    } else if (detail.type === 'connection') {
      if (detail.status === 'connected') {
        for (const [source, id] of this.pendingStops) {
          if (this.room.controlStream({ type: 'host.broadcast', action: 'stop', source, id }))
            this.pendingStops.delete(source);
        }
        for (const [source, link] of this.links) this.sync(source, link, 'resume');
      } else if (detail.status === 'reconnecting') {
        for (const [source, link] of this.links) {
          if (this.state.connections[source].status === 'authorizing') this.status(source, link.id, 'network');
          else this.change(source, { status: 'retrying' });
        }
      } else if (detail.status === 'closed') this.dispose();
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
    this.change(source, { status: status === 'cancelled' ? 'idle' : status });
  }

  private settings(source: Platform): StreamSettings {
    const { chat, donation } = platforms[source];
    const rules = this.state.connections[source].rules;
    return {
      ...rules,
      chat,
      donation,
      commands: this.state.commands,
      participation: { chat: chat && rules.chat, donation: donation && rules.donation },
    };
  }
  private sync(source: Platform, link: Link, action: 'configure' | 'resume') {
    if (this.state.connections[source].status === 'authorizing' || this.room.status !== 'connected') return;
    this.room.controlStream({ type: 'host.broadcast', action, source, id: link.id, settings: this.settings(source) });
  }
  setCommands(value: string) {
    this.update({ commands: value });
    for (const [source, link] of this.links)
      if (this.state.connections[source].rules.chat) this.sync(source, link, 'configure');
  }
  configure(source: Platform, rules: Partial<EntryRules>) {
    this.change(source, { rules: { ...this.state.connections[source].rules, ...rules } });
    const link = this.links.get(source);
    if (link) this.sync(source, link, 'configure');
  }
  connect(source: Platform, overlay = '') {
    if (this.lifetime.signal.aborted || this.room.status !== 'connected') return;
    this.room.addEventListener('room', this.onRoom);
    this.disconnect(source);
    const { chat, donation } = platforms[source];
    if (!chat && !donation) return;
    const id = crypto.randomUUID().replace(/-/g, '');
    const controller = new AbortController();
    const link: Link = { id, controller, acknowledged: false };
    this.links.set(source, link);
    controller.signal.addEventListener('abort', () => clearTimeout(link.timeout), { once: true });
    const start = (payload: { ticket: string } | { overlay: string }) => {
      if (controller.signal.aborted) return;
      this.change(source, { status: 'connecting' });
      clearTimeout(link.timeout);
      link.timeout = setTimeout(() => {
        if (this.links.get(source) !== link) return;
        this.stop(source, id);
        this.status(source, id, 'network');
      }, 15000);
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
    if (platforms[source].auth === 'overlay') {
      if (!overlay.trim() || overlay.length > 1024) return this.status(source, id, 'overlay');
      start({ overlay: overlay.trim() });
      return;
    }
    this.change(source, { status: 'authorizing' });
    link.timeout = setTimeout(() => this.status(source, id, 'auth'), 305000);
    void login(
      source,
      () => this.room.authorizeStream(source, { id, chat, donation }, controller.signal),
      controller.signal
    )
      .then((ticket) => start({ ticket }))
      .catch((error) => this.status(source, id, error instanceof LoginFailure ? error.reason : 'network'));
  }
  private stop(source: Platform, id: string) {
    if (!this.room.controlStream({ type: 'host.broadcast', action: 'stop', source, id }))
      this.pendingStops.set(source, id);
  }
  disconnect(source: Platform) {
    const link = this.links.get(source);
    if (!link) return;
    this.links.delete(source);
    link.controller.abort();
    this.stop(source, link.id);
    this.change(source, { status: 'idle' });
  }
  hasSessions() {
    for (const source of this.links.keys()) if (this.state.connections[source].status !== 'authorizing') return true;
    return false;
  }
  disconnectAll() {
    for (const source of this.links.keys()) this.disconnect(source);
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
    this.room.removeEventListener('room', this.onRoom);
    this.disconnectAll();
    this.pendingStops.clear();
    this.listeners.clear();
  }
}
