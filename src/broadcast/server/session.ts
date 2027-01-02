import type { BroadcastError, StreamStatus } from '../control';
import { type Credentials, GrantError } from './authorization';
import type { BroadcastConnection, BroadcastEvent } from './types';

type Session = {
  chat: boolean;
  donation: boolean;
  signal: AbortSignal;
  login(signal: AbortSignal): Promise<Credentials>;
  refresh(value: string, signal: AbortSignal): Promise<Credentials>;
  browserRefresh?: boolean;
  /** A still-live server leg may outlast a frozen browser's retry budget. */
  receivingElsewhere?(): boolean;
  open(options: BroadcastConnection, refreshAfter?: number): void | Promise<void>;
  change(status: StreamStatus): void;
  receive(event: BroadcastEvent): void;
};

type SessionControl = { pause(): void; resume(): void };

// Grants belong to the room lifetime. Pausing retires only the provider connection.
export function startSession(session: Session): SessionControl | undefined {
  const { signal, change, receive, chat, donation, open, refresh: refreshGrant } = session;
  if (signal.aborted) return;
  let attempt: AbortController | undefined;
  let token: Credentials | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let refreshAt: number | undefined;
  let expiresAt: number | undefined;
  let retries = 0;
  let refreshing = false;
  let needsRefresh = false;
  let refreshedOnce = false;
  let stopped = false;
  let paused = false;
  let deferredStatus: StreamStatus | undefined;

  function endAttempt() {
    attempt?.abort();
    attempt = undefined;
    clearTimeout(timeout);
    clearTimeout(retry);
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    token = undefined;
    deferredStatus = undefined;
    signal.removeEventListener('abort', stop);
    endAttempt();
    clearTimeout(refresh);
  }
  function finish(status: StreamStatus) {
    if (stopped) return;
    if (paused) {
      token = undefined;
      deferredStatus = status;
      endAttempt();
      clearTimeout(refresh);
      return;
    }
    stop();
    change(status);
  }
  function retryLater(operation: () => Promise<void>) {
    if (stopped || paused) return;
    if (retries >= 6 && !session.receivingElsewhere?.()) return finish('network');
    endAttempt();
    change('retrying');
    retry = setTimeout(operation, Math.min(30000, 1000 * 2 ** retries));
    retries = Math.min(6, retries + 1);
  }
  function fail(reason: BroadcastError) {
    if (stopped || paused || attempt?.signal.aborted) return;
    if (reason === 'auth' && token?.refreshToken && !refreshedOnce) {
      refreshedOnce = true;
      void renew();
    } else if (reason === 'network') retryLater(connect);
    else finish(reason);
  }
  function scheduleRefresh(now: number) {
    clearTimeout(refresh);
    if (session.browserRefresh || stopped || paused || expiresAt === undefined) return;
    const deadline = token?.refreshToken ? refreshAt : expiresAt;
    if (deadline === undefined) return;
    refresh = setTimeout(token?.refreshToken ? renew : () => finish('auth'), Math.max(1, deadline - now));
  }
  function begin(next: Credentials) {
    if (stopped) return;
    token = next;
    needsRefresh = false;
    const lifetime =
      typeof next.expiresIn === 'number' && Number.isFinite(next.expiresIn) && next.expiresIn > 0
        ? Math.min(2147483000, next.expiresIn * 1000)
        : undefined;
    const now = Date.now();
    expiresAt = lifetime === undefined ? undefined : now + lifetime;
    refreshAt = lifetime === undefined ? undefined : now + Math.max(1000, lifetime - Math.min(60000, lifetime / 2));
    if (paused) return;
    scheduleRefresh(now);
    void connect();
  }
  async function renew() {
    if (stopped || paused || refreshing || !token?.refreshToken) return;
    refreshing = true;
    needsRefresh = true;
    endAttempt();
    clearTimeout(refresh);
    change('connecting');
    try {
      // Do not cancel a rotating grant on pause. Its response may contain the
      // only usable refresh token. Room shutdown still aborts it.
      const next = await refreshGrant(token.refreshToken, signal);
      refreshing = false;
      if (!stopped && token) begin({ ...token, ...next });
    } catch (error) {
      refreshing = false;
      if (stopped) return;
      if (error instanceof GrantError && error.reason !== 'network') finish(error.reason);
      else if (!paused) retryLater(renew);
    }
  }
  async function connect() {
    if (stopped || paused || !token) return;
    endAttempt();
    const current = new AbortController();
    attempt = current;
    const valid = () => !current.signal.aborted && !stopped && !paused;
    if (retries) change('retrying');
    timeout = setTimeout(() => {
      if (valid()) fail('network');
    }, 30000);
    try {
      await open(
        {
          clientId: token.clientId,
          accessToken: token.accessToken,
          chat,
          donation,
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
        session.browserRefresh && refreshAt ? Math.max(1, refreshAt - Date.now()) : undefined
      );
    } catch {
      if (valid()) fail('network');
    }
  }
  function pause() {
    if (stopped || paused) return;
    paused = true;
    endAttempt();
    clearTimeout(refresh);
  }
  function resume() {
    if (stopped || !paused) return;
    paused = false;
    if (deferredStatus) {
      finish(deferredStatus);
      return;
    }
    retries = 0;
    change('connecting');
    // Login and refresh grants can complete while paused. Their results
    // are retained, and the completion path connects only when active.
    if (!token || refreshing) return;
    const now = Date.now();
    if (token.refreshToken && (needsRefresh || (refreshAt !== undefined && now >= refreshAt))) {
      void renew();
    } else if (expiresAt !== undefined && now >= expiresAt) finish('auth');
    else {
      scheduleRefresh(now);
      void connect();
    }
  }

  signal.addEventListener('abort', stop, { once: true });
  change('connecting');
  void session
    .login(signal)
    .then(begin)
    .catch((error) => {
      if (!stopped) finish(error instanceof GrantError ? error.reason : 'network');
    });
  return { pause, resume };
}
