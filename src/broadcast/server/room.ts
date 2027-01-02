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
import { HybridReceiver } from './hybrid';
import { getProfilePhotos } from './profilePhotos';
import { isOAuth, oauth } from './routes';
import { savedCookie, vaultFor } from './saved';
import { startSession } from './session';
import { alertboxUrl } from './toonation';
import type { TransientGrants } from './transient';
import { twitchRpc } from './twitchStream';

import type { BroadcastConnection, BroadcastEvent } from './types';

type Link = {
  attempt?: DirectAttempt;
  hybrid?: HybridReceiver;
  transient?: string;
  credentials?: Credentials;
  renewal?: Promise<Credentials>;
  validatedAt?: number;
  sleepingEpoch?: string;
  lastLiveEpoch?: string;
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

// The host attachment is shared by up to three links. Avoid repeating
// property names in a UTF-16 string when the host uses non-ASCII commands.
function compact(settings: Omit<StreamSettings, 'commands'>) {
  const { chat, donation, multiply, step, cap, includeVideo, wonPerUnit, notifications, participation } = settings;
  return [
    chat,
    donation,
    multiply,
    step,
    cap,
    includeVideo,
    wonPerUnit,
    notifications,
    participation?.chat,
    participation?.donation,
  ];
}
function expand(raw: unknown) {
  if (!Array.isArray(raw)) return raw && typeof raw === 'object' ? raw : {};
  const [chat, donation, multiply, step, cap, includeVideo, wonPerUnit, notifications, useChat, useDonation] = raw;
  return {
    chat,
    donation,
    multiply,
    step,
    cap,
    includeVideo: includeVideo ?? undefined,
    wonPerUnit: wonPerUnit ?? undefined,
    notifications: notifications ?? undefined,
    participation: useChat == null ? undefined : { chat: useChat, donation: useDonation },
  };
}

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
  private needsSnapshot = false;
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
    private readonly checkpoint: (hidden?: boolean) => void = () => {},
    private readonly temporary?: TransientGrants,
    private readonly synchronize: () => void = () => {}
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

  auxiliaryIds() {
    return [...this.links.values()]
      .filter((link) => link.hybrid?.background || link.hybrid?.serverOwns)
      .map((link) => link.id);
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
      // A pending replacement must never be restored as authenticated.
      const epoch =
        link.status === 'live'
          ? (link.sleepingEpoch ?? link.attempt?.epoch)
          : link.hybrid?.serverOwns
            ? link.lastLiveEpoch
            : undefined;
      if (!epoch) continue;
      const proof = link.savedKey ?? (link.transient ? `~${link.transient}` : '');
      const { commands: text, ...settings } = link.settings;
      if (!commands.includes(text)) commands.push(text);
      entries.push([
        source,
        link.id,
        epoch,
        proof,
        commands.indexOf(text),
        this.links.size > 1 ? compact(settings) : settings,
        ...(link.hybrid?.background ? [1] : []),
      ]);
    }
    return entries.length ? JSON.stringify([commands, entries]) : undefined;
  }
  wake(serialized: string) {
    if (this.links.size) return;
    try {
      const [commands, entries] = JSON.parse(serialized);
      for (const [source, id, epoch, savedKey, index, raw, hidden] of entries) {
        if (
          !isPlatform(source) ||
          !validLinkId(id) ||
          !validLinkId(epoch) ||
          typeof savedKey !== 'string' ||
          (savedKey !== '' && !/^~?[\w-]{43}$/.test(savedKey))
        )
          continue;
        const settings = parseSettings(source, { ...expand(raw), commands: commands[index] });
        if (!settings) continue;
        this.links.set(source, {
          id,
          settings,
          ...(savedKey.startsWith('~') ? { transient: savedKey.slice(1) } : { savedKey: savedKey || undefined }),
          sleepingEpoch: epoch,
          status: 'live',
          commands: parseCommands(settings.commands),
          controller: new AbortController(),
        });
        if (hidden === 1) {
          this.needsSnapshot = true;
          this.hybrid(source, this.links.get(source)!).watchdog(true);
        }
      }
    } catch {
      for (const link of this.links.values()) link.hybrid?.stop();
      this.links.clear();
    }
  }
  private restart(source: Platform, link: Link) {
    this.attachSession(source, link, () => this.acquire(source, link));
  }
  private hybrid(source: Platform, link: Link) {
    return (link.hybrid ??= new HybridReceiver(
      source,
      async (renew) => {
        const { accessToken, clientId } = await this.acquire(source, link, renew);
        return {
          accessToken,
          clientId,
          chat: link.settings.chat,
          donation: link.settings.donation,
          includeVideo: () => !!link.settings.includeVideo,
        };
      },
      (event) => this.receive(source, link, event, true),
      async () => {
        await this.flush();
        if (this.needsSnapshot && !this.paused && this.links.get(source) === link) {
          this.synchronize();
          this.needsSnapshot = false;
        }
      }
    ));
  }
  watchdog(active: boolean) {
    if (this.paused || this.retired) return;
    if (active) this.needsSnapshot = true;
    for (const [source, link] of this.links)
      if (link.status === 'live' || link.hybrid) this.hybrid(source, link).watchdog(active);
    this.checkpoint();
  }
  private acquire(source: Platform, link: Link, renew = false): Promise<Credentials> {
    if (link.renewal) return link.renewal;
    if (link.credentials && !renew) return Promise.resolve(link.credentials);
    return (link.renewal = this.loadGrant(source, link)
      .then((grant) => (link.credentials = grant))
      .finally(() => {
        link.renewal = undefined;
      }));
  }
  private async loadGrant(source: Platform, link: Link): Promise<Credentials> {
    if (link.savedKey) return this.redeem(source, link.savedKey);
    const value = link.pendingGrant ?? (link.transient && (await this.temporary?.get(link.transient, source)));
    if (!value) throw new GrantError('auth');
    if (!isOAuth(source)) return { clientId: '', accessToken: value };
    const grant = await oauth[source].exchange(this.env, { refreshToken: value }, link.controller.signal);
    await this.stage(source, link, grant.refreshToken ?? value);
    return { ...grant, refreshToken: grant.refreshToken ?? value };
  }
  private async stage(source: Platform, link: Link, value?: string) {
    if (!value || link.savedKey || link.controller.signal.aborted) return;
    link.pendingGrant = value;
    if (!this.temporary) return;
    const secret = link.transient ?? nonce();
    try {
      await this.temporary.put(secret, source, value);
      if (link.controller.signal.aborted || link.savedKey) await this.temporary.delete(secret);
      else link.transient = secret;
    } catch {
      /* Live grant remains usable if both stores are unavailable. */
    }
  }
  private async validate(link: Link, seq: number) {
    const epoch = link.sleepingEpoch;
    if (!epoch) return;
    const signal = link.controller.signal;
    let status = 429,
      body = '';
    if (!link.validatedAt || Date.now() - link.validatedAt >= 10000) {
      link.validatedAt = Date.now();
      try {
        const grant = await this.acquire('twitch', link);
        const response = await twitchRpc(
          {
            ...grant,
            signal,
            chat: link.settings.chat,
            donation: link.settings.donation,
            onEvent: () => {},
            onReady: () => {},
            onError: () => {},
          },
          'validate',
          {}
        );
        status = response.status;
        body = await response.text();
      } catch {
        status = 502;
      }
    }
    if (!signal.aborted && epoch === link.sleepingEpoch)
      this.notify({ type: 'broadcast.direct', op: 'result', source: 'twitch', id: link.id, epoch, seq, status, body });
  }
  private onWakePacket(source: Platform, link: Link, packet: import('../directProtocol').DirectPacket) {
    if (packet.op === 'event') this.receive(source, link, packet.event);
    else if (packet.op === 'rpc' && source === 'twitch' && packet.method === 'validate')
      void this.validate(link, packet.seq);
    else if (packet.op === 'error') this.restart(source, link);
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
      this.clearTransient(link);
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

  private clearTransient(link: Link) {
    if (link.transient) void this.temporary?.delete(link.transient).catch(() => {});
    link.transient = undefined;
  }
  private stop(source: Platform, id?: string) {
    if (isOAuth(source)) this.grants.cancel(source, id);
    const current = this.links.get(source);
    if (current && (!id || current.id === id)) {
      this.links.delete(source);
      for (const [id, photo] of this.photos) if (photo.source === source) this.photos.delete(id);
      current.controller.abort();
      current.hybrid?.stop();
      this.clearTransient(current);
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
      if ((current.sleepingEpoch ?? current.attempt?.epoch) !== message.epoch) return;
      const packet = message.packet;
      if (packet.op === 'visibility' || packet.op === 'healthy') {
        if (current.status !== 'live') return;
        const hybrid = this.hybrid(source, current);
        if (packet.op === 'visibility') {
          if (packet.hidden) this.needsSnapshot = true;
          hybrid.visibility(packet.serial, packet.hidden);
          this.checkpoint(hybrid.background);
        } else void hybrid.healthy(packet.serial).catch(() => {});
        return;
      }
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
    this.attachSession(source, link, login);
  }
  private attachSession(source: Platform, link: Link, login: (signal: AbortSignal) => Promise<Credentials>) {
    const { id, settings } = link;
    link.lastLiveEpoch ??= link.sleepingEpoch;
    link.sleepingEpoch = undefined;
    link.session = startSession({
      browserRefresh: true,
      receivingElsewhere: () => link.hybrid?.serverOwns === true,
      signal: link.controller.signal,
      chat: settings.chat,
      donation: settings.donation,
      login: async (signal) => {
        const grant = await login(signal);
        link.credentials = grant;
        if (!link.transient) await this.stage(source, link, isOAuth(source) ? grant.refreshToken : grant.accessToken);
        return grant;
      },
      refresh: () => this.acquire(source, link, true),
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
        link.hybrid?.resetEpoch();
        link.attempt = new DirectAttempt(source, id, options, this.notify);
        link.attempt.open(refreshAfter);
      },
      change: (status) => {
        if (this.links.get(source) !== link) return;
        link.status = status;
        if (status === 'live') link.lastLiveEpoch = link.attempt?.epoch;
        this.checkpoint();
        if (status === 'live') this.schedulePhotos();
        if (!active(status)) this.stop(source, id);
        this.notify({ type: 'broadcast.status', source, id, status });
      },
      receive: (event) => this.receive(source, link, event),
    });
  }

  private receive(source: Platform, link: Link, event: BroadcastEvent, server = false) {
    if (!server && link.hybrid?.serverOwns) return;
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
              void this.acquire(source, link)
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
    for (const link of this.links.values()) {
      link.hybrid?.watchdog(false);
      link.session?.pause();
    }
    this.checkpoint();
  }

  resume() {
    if (this.retired || !this.paused) return;
    this.paused = false;
    for (const [source, link] of [...this.links]) {
      if (link.sleepingEpoch) this.restart(source, link);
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
    // Keep accepting events during a brief network handover. The original
    // tab's resume probe releases the auxiliary after queued packets drain.
    if ([...this.links.values()].some((link) => link.hybrid)) this.watchdog(true);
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
