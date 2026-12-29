import type { Platform } from './platforms';

export class LoginFailure extends Error {
  constructor(
    readonly reason: 'popup' | 'busy' | 'limited' | 'auth' | 'permission' | 'unconfigured' | 'cancelled' | 'network'
  ) {
    super(reason);
  }
}

async function read(response: Response) {
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new LoginFailure(
      error?.error === 'unconfigured'
        ? 'unconfigured'
        : response.status === 429
          ? 'limited'
          : response.status === 401
            ? 'auth'
            : response.status === 403
              ? 'permission'
              : 'network'
    );
  }
  return response.json();
}

/** Called directly by the click handler so the login window is a user gesture. */
export async function login(source: Platform, begin: () => Promise<Response>, signal: AbortSignal): Promise<string> {
  const popup = window.open('about:blank', '_blank', 'popup,width=530,height=730');
  if (!popup) throw new LoginFailure('popup');
  const close = () => {
    try {
      popup.close();
    } catch {
      /* detached by the provider */
    }
  };
  signal.addEventListener('abort', close, { once: true });
  const authorize = async () => {
    if (signal.aborted || popup.closed) throw new LoginFailure('cancelled');
    popup.document.title = 'Marble Roulette';
    // A newly opened same-origin window gets a copy of the host tab's
    // sessionStorage. Only the popup's own nonce belongs in this copy.
    popup.sessionStorage.clear();
    const { url, state } = await read(await begin());
    if (signal.aborted || popup.closed) throw new LoginFailure('cancelled');
    if (typeof state !== 'string' || !/^[\w-]{43}$/.test(state) || !url || new URL(url).protocol !== 'https:')
      throw new LoginFailure('auth');
    const key = `roulette-oauth-${source}`;
    popup.sessionStorage.setItem(key, state);
    const ticket = await new Promise<string>((resolve, reject) => {
      const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(`${key}-${state}`) : null;
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== location.origin || (event.target !== channel && event.source !== popup)) return;
        const message = event.data;
        if (message?.type !== 'roulette-oauth' || message.source !== source || message.state !== state) return;
        clear();
        if (typeof message.ticket === 'string' && /^[\w-]{43}$/.test(message.ticket)) resolve(message.ticket);
        else reject(new LoginFailure('permission'));
      };
      const cancel = () => {
        clear();
        reject(new LoginFailure('cancelled'));
      };
      const timeout = setTimeout(cancel, 5 * 60 * 1000);
      // Cross-origin opener policies can sever the window reference. The
      // callback still reaches the one-time BroadcastChannel in that case.
      const poll = channel
        ? undefined
        : setInterval(() => {
            if (popup.closed) cancel();
          }, 700);
      function clear() {
        clearTimeout(timeout);
        clearInterval(poll);
        channel?.close();
        window.removeEventListener('message', onMessage);
        signal.removeEventListener('abort', cancel);
      }
      window.addEventListener('message', onMessage);
      if (channel) channel.onmessage = onMessage;
      signal.addEventListener('abort', cancel, { once: true });
      try {
        popup.location.replace(url);
      } catch {
        cancel();
      }
    });
    return ticket;
  };
  try {
    // Callback cookies are scoped by provider, not by tab. Never let a
    // second consent flow replace another tab's proof.
    if (!navigator.locks) return await authorize();
    return await navigator.locks.request(`roulette-oauth-${source}`, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new LoginFailure('busy');
      return authorize();
    });
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
