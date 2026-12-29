import type { BroadcastError, StreamStatus } from '../control';
import { type Credentials, GrantError } from './authorization';
import type { BroadcastConnection, BroadcastEvent } from './types';

type Session = {
  chat: boolean;
  donation: boolean;
  signal: AbortSignal;
  login(signal: AbortSignal): Promise<Credentials>;
  refresh(value: string, signal: AbortSignal): Promise<Credentials>;
  open(options: BroadcastConnection): void | Promise<void>;
  change(status: StreamStatus): void;
  receive(event: BroadcastEvent): void;
};

// One credential set per live provider in the owning room's volatile memory.
// The room owns the abort signal; stopping also retires in-flight grants.
export function startSession(session: Session) {
  const { signal, change, receive, chat, donation, open, refresh: refreshGrant } = session;
  if (signal.aborted) return;
  let attempt: AbortController | undefined;
  let token: Credentials | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let refreshing = false;
  let refreshedOnce = false;
  let stopped = false;
  function endAttempt() {
    attempt?.abort();
    clearTimeout(timeout);
    clearTimeout(retry);
  }
  function stop() {
    stopped = true;
    token = undefined;
    signal.removeEventListener('abort', stop);
    endAttempt();
    clearTimeout(refresh);
  }
  function finish(status: StreamStatus) {
    if (stopped) return;
    stop();
    change(status);
  }
  function retryLater(operation: () => Promise<void>) {
    if (retries >= 6) return finish('network');
    endAttempt();
    change('retrying');
    retry = setTimeout(operation, Math.min(30000, 1000 * 2 ** retries++));
  }
  function fail(reason: BroadcastError) {
    if (stopped || attempt?.signal.aborted) return;
    if (reason === 'auth' && token?.refreshToken && !refreshedOnce) {
      refreshedOnce = true;
      void renew();
    } else if (reason === 'network') retryLater(connect);
    else finish(reason);
  }
  function begin(next: Credentials) {
    if (stopped) return;
    token = next;
    clearTimeout(refresh);
    if (next.expiresIn) {
      const lifetime = Math.min(2147483000, next.expiresIn * 1000);
      refresh = next.refreshToken
        ? setTimeout(renew, Math.max(1000, lifetime - Math.min(60000, lifetime / 2)))
        : setTimeout(() => finish('auth'), lifetime);
    }
    void connect();
  }
  async function renew() {
    if (stopped || refreshing || !token?.refreshToken) return;
    refreshing = true;
    endAttempt();
    clearTimeout(refresh);
    change('connecting');
    try {
      const next = await refreshGrant(token.refreshToken, signal);
      if (!stopped && token) begin({ ...token, ...next });
    } catch (error) {
      if (stopped) return;
      if (error instanceof GrantError && error.reason !== 'network') finish(error.reason);
      else retryLater(renew);
    } finally {
      refreshing = false;
    }
  }
  async function connect() {
    if (stopped || !token) return;
    endAttempt();
    const current = new AbortController();
    attempt = current;
    const valid = () => !current.signal.aborted && !stopped;
    if (retries) change('retrying');
    timeout = setTimeout(() => {
      if (valid()) fail('network');
    }, 30000);
    try {
      await open({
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
      });
    } catch {
      if (valid()) fail('network');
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
}
