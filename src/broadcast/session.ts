import type { EntryRules } from './entries';
import { type Credentials, credentials, LoginFailure, login } from './login';
import { type Platform, platforms } from './platforms';
import type { BroadcastConnector, BroadcastError, BroadcastEvent, BroadcastRequest } from './types';

// No platform scripts or sockets are loaded for normal rooms.
const modules: Record<Platform, () => Promise<BroadcastConnector>> = {
  twitch: async () => (await import('./twitch')).connectTwitch,
  chzzk: async () => (await import('./chzzk')).connectChzzk,
  soop: async () => (await import('./soop')).connectSoop,
  toonation: async () => (await import('./toonation')).connectToonation,
};

export type SessionStatus =
  | 'idle'
  | 'authorizing'
  | 'connecting'
  | 'live'
  | 'retrying'
  | BroadcastError
  | LoginFailure['reason'];

export function active(status: SessionStatus) {
  return status === 'authorizing' || status === 'connecting' || status === 'live' || status === 'retrying';
}

/** Lifetime is the host room, independent of the active settings tab. */
export function startSession(
  source: Platform,
  api: BroadcastRequest,
  rules: EntryRules,
  overlay: string,
  change: (state: SessionStatus) => void,
  receive: (event: BroadcastEvent) => void
): () => void {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let attempt: AbortController | undefined;
  let token: Credentials;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let refreshing = false;
  let refreshedOnce = false;
  function endAttempt() {
    attempt?.abort();
    clearTimeout(timeout);
    clearTimeout(retry);
  }
  function stop() {
    lifetime.abort();
    endAttempt();
    clearTimeout(refresh);
  }
  function finish(status: SessionStatus) {
    if (signal.aborted) return;
    stop();
    change(status === 'cancelled' ? 'idle' : status);
  }
  function retryLater(operation: () => Promise<void>) {
    if (retries >= 6) return finish('network');
    endAttempt();
    change('retrying');
    retry = setTimeout(operation, Math.min(30000, 1000 * 2 ** retries++));
  }
  function fail(reason: BroadcastError) {
    if (signal.aborted || attempt?.signal.aborted) return;
    if (reason === 'auth' && token.refreshToken && !refreshedOnce) {
      refreshedOnce = true;
      void renew();
    } else if (reason === 'network') retryLater(connect);
    else finish(reason);
  }
  function begin(next: Credentials) {
    token = next;
    clearTimeout(refresh);
    if (next.refreshToken && next.expiresIn) {
      refresh = setTimeout(renew, Math.min(2147483000, Math.max(10000, (next.expiresIn - 60) * 1000)));
    }
    void connect();
  }
  async function renew() {
    if (signal.aborted || refreshing) return;
    refreshing = true;
    endAttempt();
    clearTimeout(refresh);
    change('connecting');
    try {
      const next = await credentials(api, 'refresh', { refreshToken: token.refreshToken }, signal);
      if (!signal.aborted) begin({ ...token, ...next });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof LoginFailure && error.reason !== 'network') finish(error.reason);
      else retryLater(renew);
    } finally {
      refreshing = false;
    }
  }
  async function connect() {
    if (signal.aborted) return;
    endAttempt();
    const current = new AbortController();
    attempt = current;
    const valid = () => !current.signal.aborted && !signal.aborted;
    change(retries ? 'retrying' : 'connecting');
    timeout = setTimeout(() => {
      if (valid()) fail('network');
    }, 30000);
    try {
      const run = await modules[source]();
      if (!valid()) return;
      await run(
        {
          clientId: token.clientId,
          accessToken: token.accessToken,
          chat: rules.chat,
          donation: rules.donation,
          signal: current.signal,
          onEvent: (event) => {
            if (valid()) receive(event);
          },
          onError: (reason) => {
            if (valid()) fail(reason);
          },
          onReady: () => {
            if (!valid()) return;
            clearTimeout(timeout);
            refreshedOnce = false;
            retries = 0;
            change('live');
          },
        },
        api
      );
    } catch {
      if (valid()) fail('network');
    }
  }
  if (platforms[source].auth === 'oauth') {
    change('authorizing');
    const timer = setTimeout(() => finish('auth'), 305000);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    void login(source, api, rules.chat, rules.donation, signal)
      .then((next) => {
        clearTimeout(timer);
        if (!signal.aborted) begin(next);
      })
      .catch((error) => finish(error instanceof LoginFailure ? error.reason : 'network'));
  } else begin({ accessToken: overlay, clientId: '' });
  return stop;
}
