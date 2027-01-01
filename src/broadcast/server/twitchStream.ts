import { type Json, object, providerJson } from './http';
import { RecentEventIds } from './recentEventIds';
import { closeSocket, listenSocket, upgradeSocket, type WorkerSocket } from './socket';
import type { BroadcastConnection, BroadcastEvent } from './types';

const EVENTSUB = 'wss://eventsub.wss.twitch.tv/ws';
const SUBSCRIPTIONS = 'https://api.twitch.tv/helix/eventsub/subscriptions';
const VALIDATE = 'https://id.twitch.tv/oauth2/validate';
const VALIDATION_INTERVAL = 60 * 60 * 1000;
type Failure = Parameters<BroadcastConnection['onError']>[0];
function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function reconnectUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' &&
      url.hostname === 'eventsub.wss.twitch.tv' &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.hash &&
      (url.pathname === '/ws' || (url.pathname === '/' && url.search.length > 1))
      ? value
      : null;
  } catch {
    return null;
  }
}

function chatNotification(event: Json): BroadcastEvent | null {
  // Shared Chat messages from other channels must not trigger this channel's game.
  if (event.source_broadcaster_user_id != null && event.source_broadcaster_user_id !== event.broadcaster_user_id)
    return null;
  const message = object(event.message);
  if (
    !id(event.message_id) ||
    !id(event.chatter_user_id) ||
    typeof event.chatter_user_name !== 'string' ||
    !event.chatter_user_name.trim() ||
    event.chatter_user_name.length > 64 ||
    typeof message.text !== 'string' ||
    message.text.length > 500
  )
    return null;
  return {
    type: 'chat',
    eventId: event.message_id,
    userId: event.chatter_user_id,
    displayName: event.chatter_user_name,
    text: message.text,
  };
}

function cheerNotification(event: Json, metadata: Json): BroadcastEvent | null {
  if (
    event.is_anonymous !== false ||
    !id(metadata.message_id) ||
    !id(event.user_id) ||
    typeof event.user_name !== 'string' ||
    !event.user_name.trim() ||
    event.user_name.length > 64 ||
    typeof event.bits !== 'number' ||
    !Number.isSafeInteger(event.bits) ||
    event.bits < 1 ||
    event.bits > 1_000_000_000
  )
    return null;
  return {
    type: 'donation',
    eventId: metadata.message_id,
    userId: event.user_id,
    displayName: event.user_name,
    amount: event.bits,
  };
}

function decodeNotification(
  metadata: Json,
  payload: Json,
  broadcaster: string,
  chat: boolean,
  donation: boolean
): BroadcastEvent | null {
  const subscription = object(payload.subscription);
  const condition = object(subscription.condition);
  const event = object(payload.event);
  if (
    subscription.version !== '1' ||
    condition.broadcaster_user_id !== broadcaster ||
    event.broadcaster_user_id !== broadcaster
  )
    return null;
  if (chat && subscription.type === 'channel.chat.message' && condition.user_id === broadcaster)
    return chatNotification(event);
  if (donation && subscription.type === 'channel.cheer') return cheerNotification(event, metadata);
  return null;
}

/** Listen to the broadcaster's own Twitch account. The caller owns retry policy. */
export function connectTwitch(connection: BroadcastConnection): void {
  const { clientId, accessToken, chat, donation, signal } = connection;
  let stopped = false;
  let ready = false;
  let broadcaster = '';
  const lifetime = new AbortController();
  let active: WorkerSocket | null = null;
  let pending: WorkerSocket | null = null;
  let handoffUrl: string | null = null;
  const sockets = new Set<WorkerSocket>();
  const listeners = new Map<WorkerSocket, () => void>();
  const timers = new Map<WorkerSocket, ReturnType<typeof setTimeout>>();
  const seen = new RecentEventIds();
  let validationTimer: ReturnType<typeof setInterval> | undefined;

  function clearSocketTimer(socket: WorkerSocket) {
    const timer = timers.get(socket);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(socket);
  }

  function close(socket: WorkerSocket) {
    clearSocketTimer(socket);
    sockets.delete(socket);
    listeners.get(socket)?.();
    listeners.delete(socket);
    closeSocket(socket);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    lifetime.abort();
    signal.removeEventListener('abort', stop);
    if (validationTimer !== undefined) clearInterval(validationTimer);
    for (const socket of sockets) close(socket);
    active = null;
    pending = null;
    handoffUrl = null;
    seen.clear();
  }

  function fail(reason: Failure) {
    if (stopped) return;
    stop();
    connection.onError(reason);
  }

  async function validate(): Promise<boolean> {
    try {
      const { status, data } = await providerJson(VALIDATE, {
        signal: lifetime.signal,
        headers: { Authorization: `OAuth ${accessToken}` },
      });
      if (stopped) return false;
      if (status !== 200) {
        fail(status === 401 ? 'auth' : status === 403 ? 'permission' : 'network');
        return false;
      }
      if (
        data.client_id !== clientId ||
        typeof data.user_id !== 'string' ||
        !/^\d+$/.test(data.user_id) ||
        (broadcaster && broadcaster !== data.user_id) ||
        typeof data.expires_in !== 'number' ||
        !Number.isFinite(data.expires_in) ||
        data.expires_in <= 0
      ) {
        fail('auth');
        return false;
      }
      const scopes = Array.isArray(data.scopes) ? data.scopes : [];
      if ((chat && !scopes.includes('user:read:chat')) || (donation && !scopes.includes('bits:read'))) {
        fail('permission');
        return false;
      }
      broadcaster = data.user_id;
      return true;
    } catch {
      fail('network');
      return false;
    }
  }

  async function subscribe(session: string) {
    const types = [...(chat ? ['channel.chat.message'] : []), ...(donation ? ['channel.cheer'] : [])];
    try {
      for (const type of types) {
        const condition =
          type === 'channel.chat.message'
            ? { broadcaster_user_id: broadcaster, user_id: broadcaster }
            : { broadcaster_user_id: broadcaster };
        const { status } = await providerJson(SUBSCRIPTIONS, {
          signal: lifetime.signal,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Client-Id': clientId,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type,
            version: '1',
            condition,
            transport: { method: 'websocket', session_id: session },
          }),
        });
        if (stopped) return;
        if (status < 200 || status >= 300) {
          fail(
            status === 401
              ? 'auth'
              : status === 403
                ? 'permission'
                : status === 400 || status === 404
                  ? 'unavailable'
                  : 'network'
          );
          return;
        }
      }
      if (!stopped && !ready) {
        ready = true;
        connection.onReady();
      }
    } catch {
      fail('network');
    }
  }

  function notify(metadata: Json, payload: Json) {
    const result = decodeNotification(metadata, payload, broadcaster, chat, donation);
    if (!result) return;
    const key = `${result.type}:${result.eventId}`;
    if (!seen.accept(key)) return;
    connection.onEvent(result);
  }

  async function open(url: string, handoff: boolean) {
    if (handoff) handoffUrl = url;
    let socket: WorkerSocket;
    try {
      socket = await upgradeSocket(url, lifetime.signal);
    } catch {
      fail('network');
      return;
    }
    if (stopped) {
      closeSocket(socket);
      return;
    }
    sockets.add(socket);
    if (handoff) {
      pending = socket;
    } else active = socket;
    let welcomed = false;
    let keepaliveSeconds = 10;
    function watchdog(ms: number) {
      clearSocketTimer(socket);
      timers.set(
        socket,
        setTimeout(() => fail('network'), ms)
      );
    }
    watchdog(15_000);
    function welcome(session: Json) {
      if (
        welcomed ||
        !id(session.id) ||
        typeof session.keepalive_timeout_seconds !== 'number' ||
        !Number.isFinite(session.keepalive_timeout_seconds) ||
        session.keepalive_timeout_seconds < 1 ||
        session.keepalive_timeout_seconds > 600
      ) {
        fail('network');
        return;
      }
      welcomed = true;
      keepaliveSeconds = session.keepalive_timeout_seconds;
      watchdog((keepaliveSeconds + 5) * 1000);
      if (handoff) {
        const old = active;
        active = socket;
        pending = null;
        handoffUrl = null;
        if (old && old !== socket) close(old);
      } else void subscribe(session.id);
    }

    function reconnect(session: Json) {
      const next = reconnectUrl(session.reconnect_url);
      if (next && next === handoffUrl && socket === active) return;
      if (!next || pending || handoffUrl || socket !== active) {
        fail('network');
        return;
      }
      void open(next, true);
    }

    function sessionMessage(type: unknown, metadata: Json, payload: Json) {
      if (!welcomed) {
        fail('network');
        return;
      }
      watchdog((keepaliveSeconds + 5) * 1000);
      if (type === 'notification') notify(metadata, payload);
      else if (type === 'session_reconnect') reconnect(object(payload.session));
      else if (type === 'revocation') {
        const status = object(payload.subscription).status;
        // Explicit revocation ends consent.
        fail(status === 'user_removed' ? 'ended' : status === 'version_removed' ? 'unavailable' : 'permission');
      }
    }

    const receive = (message: MessageEvent) => {
      if (stopped || !sockets.has(socket)) return;
      if (typeof message.data !== 'string' || message.data.length > 65_536) {
        fail('network');
        return;
      }
      let frame: Json;
      try {
        frame = object(JSON.parse(message.data));
      } catch {
        fail('network');
        return;
      }
      const metadata = object(frame.metadata);
      const payload = object(frame.payload);
      const type = metadata.message_type;
      if (type === 'session_welcome') welcome(object(payload.session));
      else if (
        type === 'session_keepalive' ||
        type === 'notification' ||
        type === 'session_reconnect' ||
        type === 'revocation'
      )
        sessionMessage(type, metadata, payload);
    };
    try {
      listeners.set(
        socket,
        listenSocket(socket, receive, () => fail('network'))
      );
      socket.accept();
    } catch {
      fail('network');
    }
  }

  if (signal.aborted) return;
  signal.addEventListener('abort', stop, { once: true });
  if (!clientId || !accessToken || (!chat && !donation)) {
    fail('unavailable');
    return;
  }
  if (typeof fetch === 'undefined') {
    fail('unavailable');
    return;
  }
  void validate().then((valid) => {
    if (!valid || stopped) return;
    validationTimer = setInterval(() => {
      void validate();
    }, VALIDATION_INTERVAL);
    void open(EVENTSUB, false);
  });
}
