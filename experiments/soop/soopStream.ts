import type { BroadcastConnection, BroadcastEvent } from '../../src/broadcast/server/types';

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

const SDK_URL = 'https://static.sooplive.com/build/chat-sdk/sooplive-chat-sdk.js';
const BOOT_PATH = '/__soop_sdk_bootstrap__';
// The SDK selects a WSS port per broadcast. Chromium enforces connect-src
// independently of Puppeteer's HTTP request interception.
const CHAT_PORTS = ['8001', '8041', '8061', '9001'];
const CHAT_SOURCES = CHAT_PORTS.map((port) => `wss://*.sooplive.com:${port}/Websocket/`);
export const SOOP_SDK_CSP = [
  "default-src 'none'",
  'script-src https://static.sooplive.com',
  [
    'connect-src https://*.sooplive.com wss://*.sooplive.com https://*.sooplive.co.kr wss://*.sooplive.co.kr',
    ...CHAT_SOURCES,
  ].join(' '),
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function soopHost(url: URL): boolean {
  if (url.username || url.password || url.hash) return false;
  if (url.port) {
    return (
      url.protocol === 'wss:' &&
      CHAT_PORTS.includes(url.port) &&
      /^chat-[0-9a-f]{8}\.sooplive\.com$/.test(url.hostname) &&
      /^\/Websocket\/[a-zA-Z0-9_-]{1,64}$/.test(url.pathname) &&
      !url.search
    );
  }
  return (
    (url.protocol === 'https:' || url.protocol === 'wss:') &&
    (url.hostname === 'sooplive.com' ||
      url.hostname.endsWith('.sooplive.com') ||
      url.hostname === 'sooplive.co.kr' ||
      url.hostname.endsWith('.sooplive.co.kr'))
  );
}

// Only an injected test browser can run this experiment. It has no production
// launcher, account registration, room binding or deployable route.
type ProbeRequest = {
  url(): string;
  isNavigationRequest(): boolean;
  respond(response: Record<string, unknown>): Promise<void>;
  continue(): Promise<void>;
  abort(): Promise<void>;
};

type Page = {
  on(name: 'request', listener: (request: ProbeRequest) => void): void;
  on(name: 'error' | 'close', listener: () => void): void;
  setRequestInterception(value: boolean): Promise<void>;
  goto(url: string, options: { waitUntil: string; timeout: number }): Promise<unknown>;
  exposeFunction(name: string, callback: (value: unknown) => void): Promise<void>;
  addScriptTag(options: { url: string }): Promise<unknown>;
  evaluate<T>(callback: (input: T) => Promise<void>, input: T): Promise<unknown>;
};

type Browser = {
  version(): Promise<string>;
  close(): Promise<void>;
  newPage(): Promise<Page>;
  on(name: 'disconnected', listener: () => void): void;
};
type LaunchBrowser = (binding: object) => Promise<Browser>;

type SdkWindow = Window & {
  SOOP: {
    ChatSDK: new (
      clientId: string
    ) => {
      init?: () => unknown;
      setAuth: (token: string) => void;
      handleReady?: (callback: () => void) => void;
      handleError: (callback: (error: unknown) => void) => void;
      handleChatClosed: (callback: () => void) => void;
      handleMessageReceived: (callback: (action: unknown, message: unknown) => void) => void;
      connect: () => unknown;
    };
  };
  __soopRelay: (message: unknown) => Promise<void>;
};

/** Injectable launcher for offline tests. */
export async function connectSoopWithLauncher(
  options: BroadcastConnection,
  browserBinding: object,
  origin: string,
  launch: LaunchBrowser
): Promise<void> {
  if (options.signal.aborted) return;
  let base: URL;
  try {
    base = new URL(origin);
    if (
      base.protocol !== 'https:' ||
      base.origin !== origin ||
      !options.clientId ||
      !options.accessToken ||
      (!options.chat && !options.donation) ||
      !browserBinding
    )
      throw new Error();
  } catch {
    options.onError('unavailable');
    return;
  }
  const bootstrap = origin + BOOT_PATH;
  let browser: Browser | undefined;
  let stopped = false;
  let ready = false;
  let sequence = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const prefix = `soop:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  let complete: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const stop = (reason?: Parameters<BroadcastConnection['onError']>[0]) => {
    if (stopped) return;
    stopped = true;
    options.signal.removeEventListener('abort', abort);
    if (deadline !== undefined) clearTimeout(deadline);
    if (heartbeat !== undefined) clearInterval(heartbeat);
    try {
      if (reason && !options.signal.aborted) options.onError(reason);
    } finally {
      if (browser) {
        const closing = browser.close().catch(() => {});
        let timer: ReturnType<typeof setTimeout>;
        const limit = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5000);
        });
        void Promise.race([closing, limit]).finally(() => {
          clearTimeout(timer);
          complete();
        });
      } else complete();
    }
  };
  const abort = () => stop();
  options.signal.addEventListener('abort', abort, { once: true });
  deadline = setTimeout(() => stop('network'), 30_000);
  async function start() {
    try {
      if (stopped) return;
      const launched = await launch(browserBinding);
      if (stopped) {
        await launched.close().catch(() => {});
        return;
      }
      browser = launched;
      browser.on('disconnected', () => stop('network'));
      // Keep CDP active while the session is owned by this worker. If the
      // worker disappears, Browser Run's inactivity timeout releases it.
      let checking = false;
      heartbeat = setInterval(() => {
        if (!browser || stopped || checking) return;
        checking = true;
        void browser
          .version()
          .catch(() => stop('network'))
          .finally(() => {
            checking = false;
          });
      }, 30_000);
      const page = await browser.newPage();
      if (stopped) return;
      page.on('error', () => stop('network'));
      page.on('close', () => stop('network'));
      await page.setRequestInterception(true);
      let initial = true;
      page.on('request', (request) => {
        if (initial && request.isNavigationRequest() && request.url() === bootstrap) {
          initial = false;
          void request
            .respond({
              status: 200,
              contentType: 'text/html; charset=utf-8',
              headers: {
                'Content-Security-Policy': SOOP_SDK_CSP,
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
              },
              body: '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>',
            })
            .catch(() => stop('network'));
          return;
        }
        let allowed = false;
        try {
          const url = new URL(request.url());
          allowed = !request.isNavigationRequest() && soopHost(url);
        } catch {}
        void (allowed ? request.continue() : request.abort()).catch(() => stop('network'));
      });
      await page.goto(bootstrap, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      if (stopped) return;
      await page.exposeFunction('__soopRelay', (value: unknown) => {
        if (stopped || !record(value)) return;
        if (value.type === 'ready') {
          if (!ready) {
            ready = true;
            if (deadline !== undefined) clearTimeout(deadline);
            options.onReady();
          }
        } else if (value.type === 'error') {
          const reason = value.reason;
          if (
            reason === 'auth' ||
            reason === 'permission' ||
            reason === 'network' ||
            reason === 'unavailable' ||
            reason === 'ended'
          )
            stop(reason);
        } else if (ready && value.type === 'event') {
          const mapped = mapSoopMessage(value.action, value.message, `${prefix}:${++sequence}`);
          if (mapped && ((mapped.type === 'chat' && options.chat) || (mapped.type === 'donation' && options.donation)))
            options.onEvent(mapped);
        }
      });
      if (stopped) return;
      await page.addScriptTag({ url: SDK_URL });
      if (stopped) return;
      await page.evaluate(
        async ({ clientId, accessToken, chat, donation }) => {
          const scope = window as unknown as SdkWindow;
          const send = (message: unknown) => {
            void scope.__soopRelay(message).catch(() => {});
          };
          const failure = (error: unknown) => {
            const value = error as { code?: unknown; status?: unknown; statusCode?: unknown } | null;
            const code = value && typeof value === 'object' ? value.code || value.status || value.statusCode : value;
            send({
              type: 'error',
              reason: String(code) === '401' ? 'auth' : String(code) === '403' ? 'permission' : 'network',
            });
          };
          try {
            if (!scope.SOOP || typeof scope.SOOP.ChatSDK !== 'function') {
              send({ type: 'error', reason: 'unavailable' });
              return;
            }
            const sdk = new scope.SOOP.ChatSDK(clientId);
            if (typeof sdk.init === 'function') await sdk.init();
            sdk.handleError(failure);
            sdk.handleChatClosed(() => send({ type: 'error', reason: 'network' }));
            // LOGIN only acknowledges the chat server. Wait for the SDK to
            // finish joining the broadcaster's room before counting entries.
            const joined = () => send({ type: 'ready' });
            sdk.handleReady?.(joined);
            sdk.handleMessageReceived((action, message) => {
              if (action === 'JOIN') {
                joined();
                return;
              }
              if (action === 'QUIT') {
                send({ type: 'error', reason: 'ended' });
                return;
              }
              const isChat = chat && action === 'MESSAGE';
              const isGift =
                donation &&
                (action === 'BALLOON_GIFTED' || action === 'ADBALLOON_GIFTED' || action === 'VIDEOBALLOON_GIFTED');
              if ((!isChat && !isGift) || !message || typeof message !== 'object') return;
              const data = message as Record<string, unknown>;
              if (
                typeof data.userId !== 'string' ||
                data.userId.length > 128 ||
                typeof data.userNickname !== 'string' ||
                data.userNickname.length > 128 ||
                (isChat && (typeof data.message !== 'string' || data.message.length > 500)) ||
                (isGift &&
                  (typeof data.count !== 'number' ||
                    !Number.isSafeInteger(data.count) ||
                    data.count <= 0 ||
                    data.count > 1_000_000_000))
              )
                return;
              send({
                type: 'event',
                action,
                message: {
                  userId: data.userId,
                  userNickname: data.userNickname,
                  message: isChat ? data.message : undefined,
                  count: isGift ? data.count : undefined,
                  userStatus: { isGuest: !!(data.userStatus as { isGuest?: unknown } | undefined)?.isGuest },
                },
              });
            });
            sdk.setAuth(accessToken);
            await sdk.connect();
          } catch (error) {
            failure(error);
          }
        },
        { clientId: options.clientId, accessToken: options.accessToken, chat: options.chat, donation: options.donation }
      );
      if (stopped) return;
    } catch {
      stop('network');
    }
  }
  void start();
  await done;
}
