import { acceptChzzkDonation } from '../donationPolicy';
import { type Json, object } from './http';
import { RecentEventIds } from './recentEventIds';
import { closeSocket, listenSocket, type SocketUpgrade, type WorkerSocket } from './socket';
import type { BroadcastConnection, BroadcastEvent, DirectConnection } from './types';

type Failure = Parameters<BroadcastConnection['onError']>[0];

function decode(value: unknown): Json {
  if (typeof value !== 'string') return object(value);
  try {
    return object(JSON.parse(value));
  } catch {
    return {};
  }
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function socketUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.nchat.naver.com') ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      !url.searchParams.get('auth')
    )
      return null;
    url.protocol = 'wss:';
    url.pathname = '/socket.io/';
    url.searchParams.set('EIO', '3');
    url.searchParams.set('transport', 'websocket');
    url.searchParams.delete('sid');
    return url.toString();
  } catch {
    return null;
  }
}

function httpFailure(status: number): Failure {
  return status === 401 ? 'auth' : status === 403 ? 'permission' : status === 404 ? 'unavailable' : 'network';
}

/** CHZZK uses Socket.IO 1/2 over Engine.IO 3. The caller owns reconnection. */
export function connectChzzk(
  options: DirectConnection,
  api: (action: string, data: Json, signal: AbortSignal) => Promise<Response>,
  upgrade: SocketUpgrade
): void {
  const { chat, donation, signal } = options;
  const controller = new AbortController();
  const expected = new Set<string>([...(chat ? ['CHAT'] : []), ...(donation ? ['DONATION'] : [])]);
  const subscribed = new Set<string>();
  const seenDonations = new RecentEventIds();
  const seenChat = new RecentEventIds();
  let socket: WorkerSocket | null = null;
  let detach: (() => void) | undefined;
  let stopped = false;
  let ready = false;
  let requestsDone = false;
  let connected = false;
  let engineOpen = false;
  let sessionKey = '';
  let channelId = '';
  let sequence = 0;
  let pingInterval = 0;
  let pingTimeout = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setTimeout> | undefined;
  let pongTimer: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    if (stopped) return;
    stopped = true;
    controller.abort();
    signal.removeEventListener('abort', stop);
    if (deadline !== undefined) clearTimeout(deadline);
    if (pingTimer !== undefined) clearTimeout(pingTimer);
    if (pongTimer !== undefined) clearTimeout(pongTimer);
    if (socket) {
      detach?.();
      detach = undefined;
      closeSocket(socket);
      socket = null;
    }
    seenChat.clear();
    seenDonations.clear();
  }

  function fail(reason: Failure) {
    if (stopped) return;
    stop();
    options.onError(reason);
  }

  function checkReady() {
    if (!stopped && !ready && requestsDone && subscribed.size === expected.size) {
      ready = true;
      if (deadline !== undefined) clearTimeout(deadline);
      options.onReady();
    }
  }

  function schedulePing() {
    if (pingTimer !== undefined) clearTimeout(pingTimer);
    pingTimer = setTimeout(() => {
      if (stopped || !socket) return;
      try {
        socket.send('2');
      } catch {
        fail('network');
        return;
      }
      pongTimer = setTimeout(() => fail('network'), pingTimeout);
    }, pingInterval);
  }

  async function subscribe() {
    try {
      for (const event of expected) {
        const response = await api('subscribe', { sessionKey, event: event.toLowerCase() }, controller.signal);
        if (stopped) return;
        if (!response.ok) {
          fail(httpFailure(response.status));
          return;
        }
      }
      requestsDone = true;
      checkReady();
    } catch {
      fail('network');
    }
  }

  function system(data: Json) {
    const details = decode(data.data);
    if (data.type === 'connected') {
      if (sessionKey || typeof details.sessionKey !== 'string' || !/^[^\s\p{Cc}]{1,256}$/u.test(details.sessionKey)) {
        fail('network');
        return;
      }
      sessionKey = details.sessionKey;
      void subscribe();
    } else if (data.type === 'subscribed') {
      if (!sessionKey || !expected.has(String(details.eventType)) || !identifier(details.channelId)) return;
      if (channelId && channelId !== details.channelId) {
        fail('permission');
        return;
      }
      channelId = details.channelId;
      subscribed.add(String(details.eventType));
      checkReady();
    } else if (data.type === 'revoked' || data.type === 'unsubscribed') {
      if (expected.has(String(details.eventType))) fail(data.type === 'revoked' ? 'permission' : 'ended');
    }
  }

  function chatEvent(data: Json): BroadcastEvent | null {
    const profile = object(data.profile);
    if (
      !identifier(data.senderChannelId) ||
      typeof profile.nickname !== 'string' ||
      !profile.nickname.trim() ||
      profile.nickname.length > 64 ||
      typeof data.content !== 'string' ||
      data.content.length > 500
    )
      return null;
    const timestamp =
      typeof data.messageTime === 'number' && Number.isSafeInteger(data.messageTime) ? data.messageTime : undefined;
    if (timestamp !== undefined) {
      const key = JSON.stringify([data.senderChannelId, data.messageTime, data.content]);
      if (!seenChat.accept(key)) return null;
    }
    return {
      type: 'chat',
      // A sender and message time identify redelivery across socket renewals.
      eventId: timestamp === undefined ? `chzzk-${Date.now()}-${++sequence}` : `chat-${channelId}-${timestamp}`,
      userId: data.senderChannelId,
      displayName: profile.nickname,
      text: data.content,
      ...(timestamp !== undefined && timestamp >= 1_000_000_000_000 ? { occurredAt: timestamp } : {}),
    };
  }

  function donationEvent(data: Json): BroadcastEvent | null {
    if (
      !acceptChzzkDonation(data, options.includeVideo?.()) ||
      !identifier(data.donatorChannelId) ||
      /^(anonymous|null|undefined)$/i.test(data.donatorChannelId) ||
      typeof data.donatorNickname !== 'string' ||
      !data.donatorNickname.trim() ||
      data.donatorNickname.length > 64 ||
      (typeof data.payAmount !== 'number' && (typeof data.payAmount !== 'string' || !/^\d{1,10}$/.test(data.payAmount)))
    )
      return null;
    const amount = Number(data.payAmount);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000_000) return null;
    // The official schema does not guarantee receipts. Never infer duplicates
    // from a sender, text, amount or time window.
    const id = data.donationId ?? data.eventId;
    const receipt =
      identifier(id) || (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ? `receipt:${id}` : null;
    if (receipt && !seenDonations.accept(receipt)) return null;
    return {
      type: 'donation',
      eventId: receipt ?? `chzzk-${Date.now()}-${++sequence}`,
      userId: data.donatorChannelId,
      displayName: data.donatorNickname,
      amount,
    };
  }

  function event(name: unknown, data: Json) {
    if (!ready || data.channelId !== channelId) return;
    const result =
      name === 'CHAT' && chat ? chatEvent(data) : name === 'DONATION' && donation ? donationEvent(data) : null;
    if (result) {
      options.onHealthy?.();
      options.onEvent(result);
    }
  }

  function handshakePacket(packet: string) {
    if (engineOpen) {
      fail('network');
      return;
    }
    const handshake = decode(packet.slice(1));
    if (
      !identifier(handshake.sid) ||
      typeof handshake.pingInterval !== 'number' ||
      typeof handshake.pingTimeout !== 'number' ||
      !Number.isFinite(handshake.pingInterval) ||
      !Number.isFinite(handshake.pingTimeout) ||
      handshake.pingInterval < 100 ||
      handshake.pingInterval > 120_000 ||
      handshake.pingTimeout < 100 ||
      handshake.pingTimeout > 120_000
    ) {
      fail('network');
      return;
    }
    engineOpen = true;
    pingInterval = handshake.pingInterval;
    pingTimeout = handshake.pingTimeout;
    schedulePing();
  }

  function eventPacket(packet: string) {
    let args: unknown;
    try {
      args = JSON.parse(packet.slice(2));
    } catch {
      fail('network');
      return;
    }
    if (!Array.isArray(args) || args.length < 2) return;
    const data = decode(args[1]);
    if (args[0] === 'SYSTEM') system(data);
    else event(args[0], data);
  }

  function receive(packet: unknown) {
    if (stopped) return;
    if (typeof packet !== 'string' || packet.length > 65_536) {
      fail('network');
      return;
    }
    if (packet.startsWith('0')) return handshakePacket(packet);
    if (packet === '3' && pongTimer !== undefined) {
      clearTimeout(pongTimer);
      pongTimer = undefined;
      schedulePing();
      if (ready && connected) options.onHealthy?.();
    } else if (packet === '40' && engineOpen) connected = true;
    else if (packet === '1' || packet.startsWith('41') || packet.startsWith('44')) fail('network');
    else if (packet.startsWith('42') && connected) eventPacket(packet);
  }

  if (signal.aborted) return;
  signal.addEventListener('abort', stop, { once: true });
  if (expected.size === 0) {
    fail('unavailable');
    return;
  }
  deadline = setTimeout(() => fail('network'), 15_000);
  void (async () => {
    try {
      const response = await api('session', {}, controller.signal);
      if (stopped) return;
      if (!response.ok) {
        fail(httpFailure(response.status));
        return;
      }
      const url = socketUrl(object(await response.json()).url);
      if (stopped) return;
      if (!url) {
        fail('unavailable');
        return;
      }
      const upgraded = await upgrade(url, controller.signal);
      if (stopped) {
        closeSocket(upgraded);
        return;
      }
      socket = upgraded;
      detach = listenSocket(
        socket,
        (message) => receive(message.data),
        () => fail('network')
      );
      socket.accept?.();
    } catch {
      fail('network');
    }
  })();
}
