import type { StreamControl, StreamNotice, StreamSettings, StreamStatus } from '../control';
import type { Platform } from '../platforms';
import { parseCommands } from '../rules';
import { active } from '../session';
import { type BroadcastBindings, type Credentials, GrantError, PendingGrants } from './authorization';
import { chzzkSession } from './chzzk';
import { connectChzzk } from './chzzkStream';
import { EntryQueue, type EntryTarget } from './entries';
import { type Json, reply } from './http';
import { getProfilePhotos } from './profilePhotos';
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
  session?: ReturnType<typeof startSession>;
  profile?: Pick<BroadcastConnection, 'accessToken' | 'clientId' | 'signal'>;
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
  private paused = false;
  private readonly photos = new Map<string, { source: 'twitch' | 'chzzk'; userId: string }>();
  private photoTimer?: ReturnType<typeof setTimeout>;
  private photoBatch?: AbortController;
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
      for (const [id, photo] of this.photos) if (photo.source === source) this.photos.delete(id);
      current.controller.abort();
      if (!this.links.size) clearTimeout(this.idle);
    }
  }

  control(message: StreamControl) {
    if (this.retired) return;
    const { source, id, action } = message;
    const notify = (status: StreamStatus) => this.notify({ type: 'broadcast.status', source, id, status });
    if (action === 'stop') return this.stop(source, id);
    if (this.paused) return;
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
    link.session = startSession({
      signal: link.controller.signal,
      chat: settings.chat,
      donation: settings.donation,
      login,
      refresh: async (refreshToken, signal) => {
        if (!isOAuth(source)) throw new GrantError('auth');
        return oauth[source].exchange(this.env, { refreshToken }, signal);
      },
      open: (options) => {
        if (isOAuth(source)) {
          const { clientId, accessToken, signal } = options;
          link.profile = { clientId, accessToken, signal };
          signal.addEventListener(
            'abort',
            () => {
              if (link.profile?.signal === signal) link.profile = undefined;
            },
            { once: true }
          );
        }
        return connectors[source](options);
      },
      change: (status) => {
        if (this.links.get(source) !== link) return;
        link.status = status;
        if (status === 'live') this.schedulePhotos();
        if (!active(status)) this.stop(source, id);
        notify(status);
      },
      receive: (event) => {
        if (this.paused || this.links.get(source) !== link || link.settings.participation?.[event.type] === false)
          return;
        const { userId } = event;
        this.queue.receive(
          source,
          event,
          link.settings,
          link.commands,
          isOAuth(source) && this.room.saveProfile
            ? (participantId) => {
                if (this.links.get(source) !== link || this.paused) return;
                this.photos.set(participantId, { source, userId });
                this.schedulePhotos();
              }
            : undefined
        );
      },
    });
  }

  // Profile requests never hold up admissions, a round start or another
  // provider's event queue. Run one bounded batch at a time per room.
  private schedulePhotos() {
    if (this.photoTimer !== undefined || this.photoBatch || !this.photos.size || this.paused || this.retired) return;
    // If a token is rotating, its next live connection will wake this queue.
    if (![...this.links.values()].some((link) => link.profile && link.status === 'live')) return;
    this.photoTimer = setTimeout(() => {
      this.photoTimer = undefined;
      void this.loadPhotos().catch(() => {});
    }, 80);
  }

  private async loadPhotos() {
    const first = Array.from(this.photos.values()).find(({ source }) => {
      const link = this.links.get(source);
      return link?.status === 'live' && link.profile && !link.profile.signal.aborted;
    });
    if (!first) return;
    const { source } = first;
    const connection = this.links.get(source)?.profile;
    const members = new Map<string, string>();
    for (const [participantId, photo] of this.photos) {
      if (photo.source !== source) continue;
      members.set(photo.userId, participantId);
      if (members.size === 32) break;
    }
    if (!connection || connection.signal.aborted) return;
    const task = new AbortController();
    this.photoBatch = task;
    try {
      const signal = AbortSignal.any([connection.signal, task.signal]);
      await getProfilePhotos(source, [...members.keys()], this.env, { ...connection, signal }, (userId, image) => {
        const participantId = members.get(userId);
        if (participantId && !signal.aborted && this.photos.delete(participantId))
          this.room.saveProfile?.(participantId, image);
      });
    } finally {
      // Only retain an unfinished lookup across a genuine connection change.
      // Missing pictures and HTTP failures are never retried in a loop.
      if (!connection.signal.aborted && !task.signal.aborted) for (const id of members.values()) this.photos.delete(id);
      this.photoBatch = undefined;
      this.schedulePhotos();
    }
  }

  removeProfile(participantId: string) {
    this.photos.delete(participantId);
  }

  private cancelPhotos() {
    clearTimeout(this.photoTimer);
    this.photoTimer = undefined;
    this.photos.clear();
    this.photoBatch?.abort();
  }

  pause() {
    if (this.retired || this.paused) return;
    this.paused = true;
    this.grants.clear();
    clearTimeout(this.photoTimer);
    this.photoTimer = undefined;
    // Closing the attempt aborts the download but keeps the bounded pending
    // queue for this same tab. Explicit disconnects and resets discard it.
    this.queue.discard();
    for (const link of this.links.values()) link.session?.pause();
  }

  resume() {
    if (this.retired || !this.paused) return;
    this.paused = false;
    for (const link of this.links.values()) link.session?.resume();
  }

  flush() {
    return this.queue.flush();
  }

  clear() {
    this.cancelPhotos();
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
    this.cancelPhotos();
    this.queue.close();
    for (const source of this.links.keys()) this.stop(source);
  }
}
