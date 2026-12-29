import type { StreamControl, StreamNotice, StreamSettings, StreamStatus } from '../control';
import type { Platform } from '../platforms';
import { parseCommands } from '../rules';
import { active } from '../session';
import { type BroadcastBindings, type Credentials, GrantError, PendingGrants } from './authorization';
import { chzzkSession } from './chzzk';
import { connectChzzk } from './chzzkStream';
import { EntryQueue, type EntryTarget } from './entries';
import { type Json, reply } from './http';
import { isOAuth, oauth } from './routes';
import { startSession } from './session';
import { alertboxUrl, connectToonation } from './toonation';
import { connectTwitch } from './twitchStream';
import type { BroadcastConnection } from './types';

const connectors: Record<Platform, (options: BroadcastConnection) => void | Promise<void>> = {
  twitch: connectTwitch,
  chzzk: (options) => connectChzzk(options, chzzkSession),
  toonation: connectToonation,
};

type Link = {
  id: string;
  controller: AbortController;
  status: StreamStatus;
  settings: StreamSettings;
  commands: string[];
};

/** This object exists only inside its room's Durable Object. No credentials,
 * raw provider frames, command text or URL are added to the stored roster. */
export class RoomStreams {
  private readonly grants = new PendingGrants();
  private readonly links = new Map<Platform, Link>();
  private readonly queue: EntryQueue;
  private readonly starts: number[] = [];
  private grace: ReturnType<typeof setTimeout> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private retired = false;
  private warning?: ReturnType<typeof setTimeout>;
  private limited = 0;
  private failed = false;

  constructor(
    readonly tab: string,
    private readonly env: BroadcastBindings,
    private readonly room: EntryTarget,
    private readonly notify: (notice: StreamNotice) => void
  ) {
    this.queue = new EntryQueue(room, (limited, failed) => {
      if (this.retired) return;
      this.limited += limited;
      this.failed ||= failed;
      // If a burst fills the queue, bound warning traffic as well as writes.
      if (this.warning === undefined)
        this.warning = setTimeout(() => {
          notify({ type: 'broadcast.warning', limited: this.limited, failed: this.failed });
          this.resetWarning();
        }, 200);
    });
  }

  private resetWarning() {
    clearTimeout(this.warning);
    this.warning = undefined;
    this.limited = 0;
    this.failed = false;
  }

  activeIds() {
    return Array.from(this.links.values(), (link) => link.id);
  }

  private allowStart() {
    const now = Date.now();
    while (this.starts.length && this.starts[0] <= now - 60000) this.starts.shift();
    if (this.starts.length >= 12) return false;
    this.starts.push(now);
    return true;
  }

  async request(source: string, action: string, origin: string, data: Json) {
    if (this.retired || !isOAuth(source)) return reply(404);
    if (action === 'callback') {
      const result = this.grants.receive(oauth[source], data, origin);
      return result ? reply(200, result) : reply(403);
    }
    if (action !== 'authorize') return reply(404);
    if (!this.allowStart()) return reply(429, { error: 'limited' });
    return this.grants.begin(oauth[source], this.env, this.room.roomCode, origin, data);
  }

  private stop(source: Platform, id?: string) {
    if (isOAuth(source)) this.grants.cancel(source, id);
    const current = this.links.get(source);
    if (current && (!id || current.id === id)) {
      this.links.delete(source);
      current.controller.abort();
      if (!this.links.size) clearTimeout(this.idle);
    }
  }

  control(message: StreamControl) {
    if (this.retired) return;
    const { source, id, action } = message;
    const notify = (status: StreamStatus) => this.notify({ type: 'broadcast.status', source, id, status });
    if (action === 'stop') return this.stop(source, id);
    const { settings } = message;
    const current = this.links.get(source);
    if (message.action !== 'start') {
      if (!current || current.id !== id) return notify('network');
      if (settings.chat !== current.settings.chat || settings.donation !== current.settings.donation) {
        this.stop(source, id);
        return notify('permission');
      }
      current.settings = settings;
      current.commands = parseCommands(settings.commands);
      if (action === 'resume') notify(current.status);
      return;
    }

    let login: (signal: AbortSignal) => Promise<Credentials>;
    if (isOAuth(source)) {
      if (!oauth[source].registered(this.env)) return notify('unconfigured');
      const grant = this.grants.take(source, id, message.ticket ?? '', settings.chat, settings.donation);
      if (!grant) return notify('auth');
      login = (signal) => oauth[source].exchange(this.env, grant, signal);
    } else {
      if (!this.allowStart()) return notify('limited');
      const overlay = alertboxUrl(message.overlay);
      if (!overlay) return notify('overlay');
      login = async () => ({ clientId: '', accessToken: overlay });
    }
    this.stop(source);
    const link: Link = {
      id,
      settings,
      commands: parseCommands(settings.commands),
      status: 'connecting',
      controller: new AbortController(),
    };
    this.links.set(source, link);
    this.heartbeat();
    startSession({
      signal: link.controller.signal,
      chat: settings.chat,
      donation: settings.donation,
      login,
      refresh: async (refreshToken, signal) => {
        if (!isOAuth(source)) throw new GrantError('auth');
        return oauth[source].exchange(this.env, { refreshToken }, signal);
      },
      open: connectors[source],
      change: (status) => {
        if (this.links.get(source) !== link) return;
        link.status = status;
        if (!active(status)) this.stop(source, id);
        notify(status);
      },
      receive: (event) => {
        if (this.links.get(source) === link) this.queue.receive(source, event, link.settings, link.commands);
      },
    });
  }

  flush() {
    return this.queue.flush();
  }

  clear() {
    this.resetWarning();
    this.queue.discard();
  }

  // Stale TCP connections may not get a close event promptly. Only the
  // authenticated host's 15 s clock pings can keep credentials alive.
  heartbeat() {
    if (!this.links.size || this.retired) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.grants.clear();
      for (const [source, { id }] of this.links) {
        this.stop(source, id);
        this.notify({ type: 'broadcast.status', source, id, status: 'network' });
      }
    }, 300_000);
  }

  connected() {
    this.heartbeat();
    clearTimeout(this.grace);
    this.grace = undefined;
  }

  // A short interruption may resume only from the same in-memory tab. A new
  // tab, a reload, closing the room or a deploy always retires the old grants.
  disconnected(expired: () => void) {
    this.grants.clear();
    clearTimeout(this.idle);
    if (!this.links.size) {
      expired();
      return;
    }
    clearTimeout(this.grace);
    this.grace = setTimeout(expired, 10000);
  }

  dispose() {
    this.retired = true;
    clearTimeout(this.idle);
    clearTimeout(this.grace);
    this.grants.clear();
    this.resetWarning();
    this.queue.close();
    for (const source of this.links.keys()) this.stop(source);
  }
}
