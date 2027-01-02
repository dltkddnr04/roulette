import {
  parseSettings,
  type StreamControl,
  type StreamNotice,
  type StreamSettings,
  type StreamStatus,
  validLinkId,
} from '../control';
import { isPlatform, type Platform, platforms } from '../platforms';
import { parseCommands } from '../rules';
import { active } from '../session';
import { type BroadcastBindings, type Credentials, GrantError, nonce, PendingGrants } from './authorization';
import { DirectAttempt } from './direct';
import { EntryQueue, type EntryTarget } from './entries';
import { type Json, reply } from './http';
import { getProfilePhotos } from './profilePhotos';
import { isOAuth, oauth } from './routes';
import { savedCookie, vaultFor } from './saved';
import { startSession } from './session';
import { alertboxUrl } from './toonation';

import type { BroadcastConnection, BroadcastEvent } from './types';

type Link = {
  attempt?: DirectAttempt;
  sleepingEpoch?: string;
  fetchingPhotoGrant?: boolean;
  id: string;
  controller: AbortController;
  status: StreamStatus;
  pendingGrant?: string;
  saving?: boolean;
  savedKey?: string;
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
  // A host can send a socket stop while an HTTP restore is still in flight.
  private readonly cancelledRestores = new Map<Platform, Map<string, number>>();
  private readonly restoreBlockedUntil = new Map<Platform, number>();
  private readonly queue: EntryQueue;
  private readonly starts: number[] = [];
  private grace: ReturnType<typeof setTimeout> | undefined;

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
    private readonly notify: (notice: StreamNotice) => void,
    private readonly checkpoint: () => void = () => {}
  ) {
    this.queue = new EntryQueue(
      room,
      (limited, failed) => {
        if (this.retired) return;
        this.limited += limited;
        this.failed ||= failed;
        // If a burst fills the queue, bound warning traffic as well as writes.
        if (this.warning === undefined)
          this.warning = setTimeout(() => {
            notify({ type: 'broadcast.warning', limited: this.limited, failed: this.failed });
            this.resetWarning();
          }, 200);
      },
      (items) => {
        if (this.retired || this.paused) return;
        const visible = items.filter((item) => this.links.get(item.source)?.settings.notifications);
        if (visible.length) this.notify({ type: 'broadcast.activity', items: visible });
      }
    );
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

  // Serialized only into the authenticated host's private hibernating socket
  // attachment. Never put vault proofs into room storage, snapshots or pongs.
  snapshot() {
    const entries = [];
    const commands: string[] = [];
    for (const [source, link] of this.links) {
      const epoch = link.sleepingEpoch ?? link.attempt?.epoch;
      if (!epoch || link.status !== 'live' || !link.savedKey) continue;
      const { commands: text, ...settings } = link.settings;
      if (!commands.includes(text)) commands.push(text);
      entries.push([source, link.id, epoch, link.savedKey, commands.indexOf(text), settings]);
    }
    return entries.length ? JSON.stringify([commands, entries]) : undefined;
  }
  wake(serialized: string) {
    if (this.links.size) return;
    try {
      const [commands, entries] = JSON.parse(serialized);
      for (const [source, id, epoch, savedKey, index, raw] of entries) {
        if (
          !isPlatform(source) ||
          !validLinkId(id) ||
          !validLinkId(epoch) ||
          typeof savedKey !== 'string' ||
          !/^[\w-]{43}$/.test(savedKey)
        )
          continue;
        const settings = parseSettings(source, { ...raw, commands: commands[index] });
        if (!settings) continue;
        this.links.set(source, {
          id,
          settings,
          savedKey,
          sleepingEpoch: epoch,
          status: 'live',
          commands: parseCommands(settings.commands),
          controller: new AbortController(),
        });
      }
    } catch {
      this.links.clear();
    }
  }
  private restart(source: Platform, link: Link) {
    const key = link.savedKey;
    if (key) this.start(source, link.id, link.settings, () => this.redeem(source, key), key);
  }
  private onWakePacket(source: Platform, link: Link, packet: import('../directProtocol').DirectPacket) {
    if (packet.op === 'event') this.receive(source, link, packet.event);
    else if (packet.op === 'error' || packet.op === 'rpc') this.restart(source, link);
  }

  private allowStart() {
    const now = Date.now();
    while (this.starts.length && this.starts[0] <= now - 60000) this.starts.shift();
    if (this.starts.length >= 12) return false;
    this.starts.push(now);
    return true;
  }

  private restoreCancelled(source: Platform, id: string) {
    const now = Date.now();
    return (
      (this.restoreBlockedUntil.get(source) ?? 0) > now || (this.cancelledRestores.get(source)?.get(id) ?? 0) > now
    );
  }

  private cancelRestore(source: Platform, id: string) {
    const now = Date.now();
    let cancelled = this.cancelledRestores.get(source);
    if (!cancelled) {
      cancelled = new Map();
      this.cancelledRestores.set(source, cancelled);
    }
    // Keep several outstanding HTTP restores safe across successive stops.
    // If the bounded set fills, fail closed for the remaining request window.
    if (cancelled.size >= 128) {
      for (const [key, expires] of cancelled) if (expires <= now) cancelled.delete(key);
    }
    if (cancelled.size >= 128 && !cancelled.has(id)) {
      this.restoreBlockedUntil.set(source, now + 300_000);
      return;
    }
    cancelled.set(id, now + 300_000);
  }

  async request(source: string, action: string, origin: string, data: Json) {
    if (this.retired || this.paused || !isPlatform(source)) return reply(404);
    if (action === 'remember' || action === 'restore') {
      if (!validLinkId(data.id) || !this.env.BROADCAST_VAULT) return reply(400);
      const proof = typeof data.proof === 'string' && /^[\w-]{43}$/.test(data.proof) ? data.proof : undefined;
      if (action === 'remember') return this.remember(source, data.id, origin, proof);
      const settings = parseSettings(source, data.settings);
      if (
        !settings ||
        !proof ||
        settings.chat !== platforms[source].chat ||
        settings.donation !== platforms[source].donation
      )
        return reply(400);
      if (this.links.has(source) || this.restoreCancelled(source, data.id)) return reply(409);
      if (!this.allowStart()) return reply(429);
      this.start(source, data.id, settings, () => this.redeem(source, proof), proof);
      return reply(204);
    }
    if (!isOAuth(source)) return reply(404);
    if (action === 'callback') {
      const result = this.grants.receive(oauth[source], data, origin);
      return result ? reply(200, result) : reply(403);
    }
    if (action !== 'authorize') return reply(404);
    if (!this.allowStart()) return reply(429, { error: 'limited' });
    return this.grants.begin(oauth[source], this.env, this.room.roomCode, origin, data);
  }

  private async remember(source: Platform, id: string, origin: string, previous?: string) {
    const link = this.links.get(source);
    if (
      !link ||
      link.id !== id ||
      link.status !== 'live' ||
      !link.pendingGrant ||
      link.saving ||
      link.savedKey ||
      link.settings.chat !== platforms[source].chat ||
      link.settings.donation !== platforms[source].donation
    )
      return reply(409);
    link.saving = true;
    const value = link.pendingGrant;
    const secret = nonce();
    let vault: Awaited<ReturnType<typeof vaultFor>> | undefined;
    const current = () => !this.retired && this.links.get(source) === link && link.pendingGrant === value;
    try {
      vault = await vaultFor(this.env, source, secret);
      await vault.remember(secret, source, value);
      if (previous && current()) await (await vaultFor(this.env, source, previous)).forget();
      if (!current()) return reply(409);
      link.savedKey = secret;
      this.checkpoint();
      link.pendingGrant = undefined;
      return reply(204, undefined, savedCookie(source, origin.startsWith('https:'), secret));
    } finally {
      link.saving = false;
      if (!link.savedKey) await vault?.forget();
    }
  }

  private async redeem(source: Platform, secret: string): Promise<Credentials> {
    const vault = await vaultFor(this.env, source, secret);
    const result = await vault.redeem(secret, source);
    if (!result.ok) throw new GrantError(result.error);
    return result.grant;
  }

  private stop(source: Platform, id?: string) {
    if (isOAuth(source)) this.grants.cancel(source, id);
    const current = this.links.get(source);
    if (current && (!id || current.id === id)) {
      this.links.delete(source);
      for (const [id, photo] of this.photos) if (photo.source === source) this.photos.delete(id);
      current.controller.abort();
      this.checkpoint();
    }
  }

  control(message: StreamControl) {
    if (this.retired) return;
    const { source, id, action } = message;
    const notify = (status: StreamStatus) => this.notify({ type: 'broadcast.status', source, id, status });
    if (action === 'stop') {
      this.cancelRestore(source, id);
      return this.stop(source, id);
    }
    if (this.paused) return;
    const current = this.links.get(source);
    if (message.action === 'direct') {
      if (!current || current.id !== id) return;
      if (current.attempt?.epoch === message.epoch) current.attempt.receive(message.packet);
      else if (current.sleepingEpoch === message.epoch) this.onWakePacket(source, current, message.packet);
      return;
    }
    const { settings } = message;
    if (message.action !== 'start') {
      if (!current || current.id !== id) return notify('network');
      if (settings.chat !== current.settings.chat || settings.donation !== current.settings.donation) {
        this.stop(source, id);
        return notify('permission');
      }
      current.settings = settings;
      current.commands = parseCommands(settings.commands);
      this.checkpoint();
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
    this.start(source, id, settings, login);
  }

  private start(
    source: Platform,
    id: string,
    settings: StreamSettings,
    login: (signal: AbortSignal) => Promise<Credentials>,
    savedKey?: string
  ) {
    this.stop(source);
    const link: Link = {
      id,
      savedKey,
      settings,
      commands: parseCommands(settings.commands),
      status: 'connecting',
      controller: new AbortController(),
    };
    this.links.set(source, link);
    link.session = startSession({
      browserRefresh: true,
      signal: link.controller.signal,
      chat: settings.chat,
      donation: settings.donation,
      login: async (signal) => {
        const grant = await login(signal);
        if (!link.savedKey && this.env.BROADCAST_VAULT && !signal.aborted)
          link.pendingGrant = isOAuth(source) ? grant.refreshToken : grant.accessToken;
        return grant;
      },
      refresh: async (refreshToken, signal) => {
        if (!isOAuth(source)) throw new GrantError('auth');
        if (link.savedKey) return this.redeem(source, link.savedKey);
        const grant = await oauth[source].exchange(this.env, { refreshToken }, signal);
        if (this.env.BROADCAST_VAULT && !signal.aborted) link.pendingGrant = grant.refreshToken ?? refreshToken;
        return grant;
      },
      open: (options, refreshAfter) => {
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
        link.attempt = new DirectAttempt(source, id, options, this.notify);
        link.attempt.open(refreshAfter);
      },
      change: (status) => {
        if (this.links.get(source) !== link) return;
        link.status = status;
        this.checkpoint();
        if (status === 'live') this.schedulePhotos();
        if (!active(status)) this.stop(source, id);
        this.notify({ type: 'broadcast.status', source, id, status });
      },
      receive: (event) => this.receive(source, link, event),
    });
  }

  private receive(source: Platform, link: Link, event: BroadcastEvent) {
    if (this.paused || this.links.get(source) !== link || link.settings.participation?.[event.type] === false) return;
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
            // CHZZK channel photos use app credentials, never rotate a viewer grant for them.
            if (link.sleepingEpoch && source === 'chzzk' && this.env.CHZZK_CLIENT_ID)
              link.profile = { clientId: this.env.CHZZK_CLIENT_ID, accessToken: '', signal: link.controller.signal };
            if (link.sleepingEpoch && link.savedKey && !link.profile && !link.fetchingPhotoGrant) {
              link.fetchingPhotoGrant = true;
              void this.redeem(source, link.savedKey)
                .then(({ clientId, accessToken }) => {
                  if (link.controller.signal.aborted) return;
                  link.profile = { clientId, accessToken, signal: link.controller.signal };
                  this.schedulePhotos();
                })
                .catch(() => {})
                .finally(() => {
                  link.fetchingPhotoGrant = false;
                });
            }
            this.schedulePhotos();
          }
        : undefined
    );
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
    for (const [source, link] of [...this.links]) {
      if (link.sleepingEpoch && link.savedKey) this.restart(source, link);
      else link.session?.resume();
    }
  }

  flush() {
    return this.queue.flush();
  }

  clear() {
    this.cancelPhotos();
    this.resetWarning();
    this.queue.discard();
  }

  connected() {
    this.checkpoint();
    clearTimeout(this.grace);
    this.grace = undefined;
  }

  // A short interruption may resume only from the same in-memory tab. A new
  // tab, a reload, closing the room or a deploy always retires the old grants.
  disconnected(expired: () => void) {
    this.grants.clear();
    if (!this.links.size) {
      expired();
      return;
    }
    clearTimeout(this.grace);
    this.grace = setTimeout(expired, 10000);
  }

  dispose() {
    this.retired = true;
    clearTimeout(this.grace);
    this.grants.clear();
    this.cancelledRestores.clear();
    this.restoreBlockedUntil.clear();
    this.resetWarning();
    this.cancelPhotos();
    this.queue.close();
    for (const source of this.links.keys()) this.stop(source);
  }
}
