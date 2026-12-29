import type { Platform } from './platforms';
import type { BroadcastRequest } from './types';

export type Credentials = {
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
};

export class LoginFailure extends Error {
  constructor(readonly reason: 'popup' | 'auth' | 'permission' | 'unconfigured' | 'cancelled' | 'network') {
    super(reason);
  }
}

async function read(response: Response) {
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new LoginFailure(
      error?.error === 'unconfigured'
        ? 'unconfigured'
        : response.status === 401
          ? 'auth'
          : response.status === 403
            ? 'permission'
            : 'network'
    );
  }
  return response.json();
}

export async function credentials(
  api: BroadcastRequest,
  action: 'exchange' | 'refresh',
  data: Record<string, unknown>,
  signal: AbortSignal
): Promise<Credentials> {
  const result = await read(await api(action, data, signal));
  if (!result?.accessToken || !result.clientId) throw new LoginFailure('auth');
  return result as Credentials;
}

/** Called directly by the click handler so the login window is a user gesture. */
export async function login(
  source: Platform,
  api: BroadcastRequest,
  chat: boolean,
  donation: boolean,
  signal: AbortSignal
): Promise<Credentials> {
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
  try {
    popup.document.title = 'Marble Roulette';
    const { url, state } = await read(await api('authorize', { chat, donation }, signal));
    if (signal.aborted || popup.closed) throw new LoginFailure('cancelled');
    if (typeof state !== 'string' || !/^[\w-]{43}$/.test(state) || !url || new URL(url).protocol !== 'https:')
      throw new LoginFailure('auth');
    const key = `roulette-oauth-${source}`;
    popup.sessionStorage.setItem(key, state);
    const code = await new Promise<string>((resolve, reject) => {
      const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(`${key}-${state}`) : null;
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== location.origin || (event.target !== channel && event.source !== popup)) return;
        const message = event.data;
        if (message?.type !== 'roulette-oauth' || message.source !== source || message.state !== state) return;
        clear();
        if (typeof message.code === 'string' && message.code.length > 0) resolve(message.code);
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
    return await credentials(api, 'exchange', { code, state }, signal);
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
