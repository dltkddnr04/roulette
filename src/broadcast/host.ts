import type { SharedRoomClient } from '../sharedRoomClient';
import { DEFAULT_COMMANDS, EntryQueue, type EntryRules, parseCommands } from './entries';
import { isPlatform, type Platform, platformIds, platforms } from './platforms';
import { active, type SessionStatus, startSession } from './session';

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
    const { chat, step } = platforms[id];
    connections[id] = { status: 'idle', rules: { chat, donation: true, multiply: false, step, cap: 100 } };
  }
  return { available: null, connections, commands: DEFAULT_COMMANDS, limited: 0, failed: false };
}

export class BroadcastHost {
  private state = initial();
  private readonly listeners = new Set<() => void>();
  private readonly stops = new Map<Platform, () => void>();
  private readonly entries: EntryQueue;
  private commands = parseCommands(DEFAULT_COMMANDS);
  private readonly lifetime = new AbortController();

  constructor(private readonly room: SharedRoomClient) {
    this.entries = new EntryQueue(room, (count, failed) =>
      this.update({
        limited: this.state.limited + count,
        failed: failed || this.state.failed,
      })
    );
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
  setCommands(value: string) {
    this.commands = parseCommands(value);
    this.update({ commands: value });
  }
  configure(id: Platform, rules: Partial<EntryRules>) {
    this.change(id, { rules: { ...this.state.connections[id].rules, ...rules } });
  }
  connect(id: Platform, overlay = '') {
    this.disconnect(id);
    const rules = this.state.connections[id].rules;
    if (!rules.chat && !rules.donation) return;
    const stop = startSession(
      id,
      (action, body, signal) => this.room.broadcastRequest(id, action, body, signal),
      rules,
      overlay,
      (status) => {
        if (!active(status)) this.stops.delete(id);
        this.change(id, { status });
      },
      (event) => this.entries.receive(id, event, this.state.connections[id].rules, this.commands)
    );
    this.stops.set(id, stop);
  }
  disconnect(id: Platform) {
    this.stops.get(id)?.();
    this.stops.delete(id);
    this.change(id, { status: 'idle' });
  }
  flush() {
    return this.entries.flush();
  }
  clear() {
    if (this.lifetime.signal.aborted || this.room.status !== 'connected') return;
    this.entries.discard();
    this.room.changeRoster('clear-broadcast');
    this.dismiss();
  }
  dismiss() {
    this.update({ limited: 0, failed: false });
  }
  dispose() {
    this.lifetime.abort();
    for (const stop of this.stops.values()) stop();
    this.stops.clear();
    this.entries.close();
    this.listeners.clear();
  }
}
