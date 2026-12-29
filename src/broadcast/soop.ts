import type { BroadcastConnection, BroadcastEvent } from './types';

type Message = Record<string, unknown>;

function record(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return undefined;
  const result = value.trim();
  return result && result !== 'null' && result !== 'undefined' ? result : undefined;
}

// The SDK does not document a unique ID for MESSAGE or gift callbacks.
export function mapSoopMessage(action: unknown, message: unknown, eventId: string): BroadcastEvent | undefined {
  if (!record(message)) return undefined;
  const userId = identifier(message.userId);
  const displayName = identifier(message.userNickname);
  if (!userId || !displayName || (record(message.userStatus) && message.userStatus.isGuest === true)) return undefined;

  if (action === 'MESSAGE') {
    if (typeof message.message !== 'string' || message.message.length > 500 || !message.message.trim())
      return undefined;
    return { eventId, userId, displayName, type: 'chat', text: message.message.trim() };
  }

  // These are the documented SOOP balloon gift actions. Other gifts, subscriptions,
  // mission settlements and chat messages must not be counted as star balloons.
  if (action !== 'BALLOON_GIFTED' && action !== 'ADBALLOON_GIFTED' && action !== 'VIDEOBALLOON_GIFTED')
    return undefined;
  const count = message.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 || count > 1_000_000_000)
    return undefined;
  return { eventId, userId, displayName, type: 'donation', amount: count };
}

// The official browser SDK runs in an opaque-origin sandbox. No credentials are
// interpolated into HTML or URLs. Only the transferred port carries credentials.
const frameHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body><script>
(function () {
  let started = false;
  window.addEventListener('message', function (event) {
    if (started || event.source !== parent || !event.ports[0] || !event.data || event.data.type !== 'start') return;
    started = true;
    const port = event.ports[0];
    const credentials = event.data;
    const send = function (value) { port.postMessage(value); };
    const failure = function (error) {
      const code = error && typeof error === 'object' ? (error.code || error.status || error.statusCode) : error;
      const reason = String(code) === '401' ? 'auth' : String(code) === '403' ? 'permission' : 'network';
      send({ type: 'error', reason: reason });
    };
    const script = document.createElement('script');
    script.src = 'https://static.sooplive.com/build/chat-sdk/sooplive-chat-sdk.js';
    script.referrerPolicy = 'no-referrer';
    script.onerror = function () { send({ type: 'error', reason: 'unavailable' }); };
    script.onload = async function () {
      try {
        if (!window.SOOP || typeof window.SOOP.ChatSDK !== 'function') {
          send({ type: 'error', reason: 'unavailable' }); return;
        }
        const sdk = new window.SOOP.ChatSDK(credentials.clientId);
        // Current builds initialize on connect. Older SDK examples use init().
        if (typeof sdk.init === 'function') await sdk.init();
        sdk.handleError(failure);
        sdk.handleChatClosed(function () { send({ type: 'error', reason: 'network' }); });
        sdk.handleMessageReceived(function (action, message) {
          if (action === 'LOGIN') { send({ type: 'ready' }); return; }
          if (action === 'QUIT') { send({ type: 'error', reason: 'ended' }); return; }
          const chat = action === 'MESSAGE' && credentials.chat;
          const gift = credentials.donation && (action === 'BALLOON_GIFTED' || action === 'ADBALLOON_GIFTED' || action === 'VIDEOBALLOON_GIFTED');
          if (!chat && !gift) return;
          if (!message || typeof message !== 'object') return;
          send({ type: 'event', action: action, message: {
            userId: message.userId, userNickname: message.userNickname,
            message: chat ? message.message : undefined, count: gift ? message.count : undefined,
            userStatus: { isGuest: !!(message.userStatus && message.userStatus.isGuest) }
          } });
        });
        sdk.setAuth(credentials.accessToken);
        await sdk.connect();
      } catch (error) { failure(error); }
    };
    document.head.appendChild(script);
  });
})();
</script></body></html>`;

/** Connect once. The broadcast manager owns reconnection and timeout handling. */
export function connectSoop(options: BroadcastConnection): void {
  if (options.signal.aborted) return;
  if (typeof document === 'undefined' || typeof MessageChannel === 'undefined') {
    options.onError('unavailable');
    return;
  }
  const frame = document.createElement('iframe');
  const channel = new MessageChannel();
  let closed = false;
  let ready = false;
  let sequence = 0;
  const prefix = `soop:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    options.signal.removeEventListener('abort', cleanup);
    channel.port1.close();
    channel.port2.close();
    frame.remove();
  };
  const fail = (reason: 'auth' | 'network' | 'permission' | 'unavailable' | 'ended') => {
    if (closed) return;
    cleanup();
    options.onError(reason);
  };
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('title', 'SOOP Chat SDK');
  frame.hidden = true;
  frame.srcdoc = frameHtml;
  channel.port1.onmessage = (event: MessageEvent<unknown>) => {
    if (closed || !record(event.data)) return;
    const data = event.data;
    if (data.type === 'ready') {
      if (!ready) {
        ready = true;
        options.onReady();
      }
    } else if (data.type === 'error') {
      const reason = data.reason;
      if (
        reason === 'auth' ||
        reason === 'network' ||
        reason === 'permission' ||
        reason === 'unavailable' ||
        reason === 'ended'
      )
        fail(reason);
    } else if (data.type === 'event' && ready) {
      const mapped = mapSoopMessage(data.action, data.message, `${prefix}:${++sequence}`);
      if (mapped && ((mapped.type === 'chat' && options.chat) || (mapped.type === 'donation' && options.donation)))
        options.onEvent(mapped);
    }
  };
  channel.port1.onmessageerror = () => fail('network');
  frame.onload = () => {
    if (closed) return;
    try {
      if (!frame.contentWindow) {
        fail('network');
        return;
      }
      frame.contentWindow.postMessage(
        {
          type: 'start',
          clientId: options.clientId,
          accessToken: options.accessToken,
          chat: options.chat,
          donation: options.donation,
        },
        '*',
        [channel.port2]
      );
    } catch {
      fail('network');
    }
  };
  options.signal.addEventListener('abort', cleanup, { once: true });
  document.body.appendChild(frame);
}
