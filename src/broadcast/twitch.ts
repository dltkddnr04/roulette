import type { BroadcastConnection, BroadcastEvent } from './types';

const EVENTSUB = 'wss://eventsub.wss.twitch.tv/ws';
const SUBSCRIPTIONS = 'https://api.twitch.tv/helix/eventsub/subscriptions';
const VALIDATE = 'https://id.twitch.tv/oauth2/validate';
const REQUEST_TIMEOUT = 10_000;
const VALIDATION_INTERVAL = 60 * 60 * 1000;
type Failure = Parameters<BroadcastConnection['onError']>[0];
type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {};
}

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

/** Listen to the broadcaster's own Twitch account. The caller owns retry policy. */
export function connectTwitch(connection: BroadcastConnection): void {
  const { clientId, accessToken, chat, donation, signal } = connection;
  let stopped = false;
  let ready = false;
  let broadcaster = '';
  let active: WebSocket | null = null;
  let pending: WebSocket | null = null;
  const sockets = new Set<WebSocket>();
  const requests = new Set<AbortController>();
  const timers = new Map<WebSocket, ReturnType<typeof setTimeout>>();
  const seen = new Set<string>();
  let validationTimer: ReturnType<typeof setInterval> | undefined;

  function clearSocketTimer(socket: WebSocket) {
    const timer = timers.get(socket);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(socket);
  }

  function close(socket: WebSocket) {
    clearSocketTimer(socket);
    sockets.delete(socket);
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      /* Already closed. */
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener('abort', stop);
    if (validationTimer !== undefined) clearInterval(validationTimer);
    for (const request of requests) request.abort();
    for (const socket of sockets) close(socket);
    active = null;
    pending = null;
    seen.clear();
  }

  function fail(reason: Failure) {
    if (stopped) return;
    stop();
    connection.onError(reason);
  }

  async function request(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    requests.add(controller);
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
    try {
      if (stopped) controller.abort();
      return await fetch(url, { ...init, signal: controller.signal, redirect: 'error' });
    } finally {
      clearTimeout(timer);
      requests.delete(controller);
    }
  }

  async function validate(): Promise<boolean> {
    try {
      const response = await request(VALIDATE, { headers: { Authorization: `OAuth ${accessToken}` } });
      if (stopped) return false;
      if (!response.ok) {
        fail(response.status === 401 || response.status === 403 ? 'auth' : 'network');
        return false;
      }
      const data = record(await response.json());
      if (stopped) return false;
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
        const response = await request(SUBSCRIPTIONS, {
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
        if (!response.ok) {
          fail(
            response.status === 401
              ? 'auth'
              : response.status === 403
                ? 'permission'
                : response.status === 400 || response.status === 404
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

  function notify(metadata: RecordValue, payload: RecordValue) {
    const subscription = record(payload.subscription);
    const condition = record(subscription.condition);
    const event = record(payload.event);
    if (
      subscription.version !== '1' ||
      condition.broadcaster_user_id !== broadcaster ||
      event.broadcaster_user_id !== broadcaster
    )
      return;
    let result: BroadcastEvent;
    if (chat && subscription.type === 'channel.chat.message' && condition.user_id === broadcaster) {
      // Shared Chat messages from other channels must not trigger this channel's game.
      if (event.source_broadcaster_user_id != null && event.source_broadcaster_user_id !== broadcaster) return;
      const message = record(event.message);
      if (
        !id(event.message_id) ||
        !id(event.chatter_user_id) ||
        typeof event.chatter_user_name !== 'string' ||
        !event.chatter_user_name.trim() ||
        event.chatter_user_name.length > 64 ||
        typeof message.text !== 'string' ||
        message.text.length > 500
      )
        return;
      result = {
        type: 'chat',
        eventId: event.message_id,
        userId: event.chatter_user_id,
        displayName: event.chatter_user_name,
        text: message.text,
      };
    } else if (donation && subscription.type === 'channel.cheer') {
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
        return;
      result = {
        type: 'donation',
        eventId: metadata.message_id,
        userId: event.user_id,
        displayName: event.user_name,
        amount: event.bits,
      };
    } else return;
    const key = `${result.type}:${result.eventId}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 2048) seen.delete(seen.values().next().value as string);
    connection.onEvent(result);
  }

  function open(url: string, handoff: boolean) {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      fail('network');
      return;
    }
    sockets.add(socket);
    if (handoff) pending = socket;
    else active = socket;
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
    socket.onmessage = (message: MessageEvent) => {
      if (stopped || typeof message.data !== 'string') return;
      let frame: RecordValue;
      try {
        frame = record(JSON.parse(message.data));
      } catch {
        fail('network');
        return;
      }
      const metadata = record(frame.metadata);
      const payload = record(frame.payload);
      const session = record(payload.session);
      switch (metadata.message_type) {
        case 'session_welcome': {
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
            if (old && old !== socket) close(old);
          } else void subscribe(session.id);
          break;
        }
        case 'session_keepalive':
        case 'notification':
        case 'session_reconnect':
        case 'revocation': {
          if (!welcomed) {
            fail('network');
            return;
          }
          // Keep the server's negotiated timeout for subsequent frames.
          watchdog((keepaliveSeconds + 5) * 1000);
          if (metadata.message_type === 'notification') notify(metadata, payload);
          else if (metadata.message_type === 'revocation') {
            const status = record(payload.subscription).status;
            fail(status === 'authorization_revoked' ? 'auth' : status === 'user_removed' ? 'ended' : 'permission');
          } else if (metadata.message_type === 'session_reconnect') {
            const next = reconnectUrl(session.reconnect_url);
            if (!next || pending || socket !== active) {
              fail('network');
              return;
            }
            open(next, true);
          }
          break;
        }
      }
    };
    socket.onerror = () => fail('network');
    socket.onclose = () => fail('network');
  }

  if (signal.aborted) return;
  signal.addEventListener('abort', stop, { once: true });
  if (!clientId || !accessToken || (!chat && !donation)) {
    fail('unavailable');
    return;
  }
  if (typeof WebSocket === 'undefined' || typeof fetch === 'undefined') {
    fail('unavailable');
    return;
  }
  void validate().then((valid) => {
    if (!valid || stopped) return;
    validationTimer = setInterval(() => {
      void validate();
    }, VALIDATION_INTERVAL);
    open(EVENTSUB, false);
  });
}
