import { type Platform, platforms } from '../platforms';
import { field, type Json, providerError, providerJson, reply } from './http';

type OAuthProvider = { [K in Platform]: (typeof platforms)[K]['auth'] extends 'oauth' ? K : never }[Platform];
type Prefix = Uppercase<OAuthProvider>;
export type BroadcastBindings = Partial<Record<`${Prefix}_CLIENT_${'ID' | 'SECRET'}`, string>>;

export interface PlatformService {
  registered(env: BroadcastBindings): boolean;
  callback?(): Response;
  handle(request: Request, env: BroadcastBindings, action: string, data: Json): Promise<Response>;
}

interface Registration {
  endpoint: string;
  token: string;
  pkce?: boolean;
  codeOnlyCallback?: boolean;
  params(options: {
    clientId: string;
    redirect: string;
    state: string;
    chat: boolean;
    donation: boolean;
  }): Record<string, string>;
  tokenJson?(options: {
    clientId: string;
    secret?: string;
    grant: 'refresh_token' | 'authorization_code';
    code: unknown;
    state: unknown;
    refreshToken: unknown;
  }): Json;
  action?(action: string, data: Json): Promise<Response>;
}

export function oauthService(id: OAuthProvider, app: Registration): PlatformService {
  const prefix = id.toUpperCase() as Prefix;
  function registration(env: BroadcastBindings) {
    const clientId = env[`${prefix}_CLIENT_ID`];
    const secret = env[`${prefix}_CLIENT_SECRET`] || undefined;
    if (!field(clientId) || (!platforms[id].publicClient && !field(secret))) return null;
    return { clientId, secret };
  }
  return {
    registered: (env) => registration(env) !== null,
    callback: () => callbackPage(id, !!app.codeOnlyCallback),
    async handle(request, env, action, data) {
      const client = registration(env);
      if (!client) return reply(503, { error: 'unconfigured' });
      return authorize(request, id, app, action, data, client);
    },
  };
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function nonce(): string {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}

function callbackPath(provider: OAuthProvider) {
  return `/api/broadcast/${provider}/callback`;
}

// The registered redirect receives a short-lived authorization code only.
// A code-only callback uses the per-popup state plus an HttpOnly cookie.
function callbackPage(provider: OAuthProvider, codeOnly: boolean): Response {
  const tag = nonce();
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Marble Roulette</title></head>
<body>Marble Roulette<script nonce="${tag}">
const params = new URLSearchParams(location.search);
history.replaceState(null, '', location.pathname);
const source = '${provider}';
const key = 'roulette-oauth-' + source;
let expected;
try {expected = sessionStorage.getItem(key);sessionStorage.removeItem(key);}catch{}
const returned = params.get('state') ?? (${codeOnly} ? expected : '');
if (expected) {
  const code = returned === expected && !params.has('error') ? params.get('code') : null;
  const message = { type:'roulette-oauth', source, state:expected, code };
  if (window.opener) window.opener.postMessage(message, location.origin);
  if ('BroadcastChannel' in window) {
    const channel = new BroadcastChannel(key + '-' + expected);
    channel.postMessage(message);
    channel.close();
  }
}
window.close();
</script></body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-${tag}'`,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function authorize(
  request: Request,
  id: OAuthProvider,
  app: Registration,
  action: string,
  data: Json,
  { clientId, secret }: { clientId: string; secret?: string }
): Promise<Response> {
  const url = new URL(request.url);
  const redirect = url.origin + callbackPath(id);
  const cookieName = `mr_oauth_${id}`;
  const cookie = (value: string) =>
    cookieName +
    '=' +
    value +
    '; Path=' +
    url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1) +
    '; HttpOnly; SameSite=Lax; Max-Age=' +
    (value ? '300' : '0') +
    (url.protocol === 'https:' ? '; Secure' : '');
  if (action === 'authorize') {
    if (typeof data.chat !== 'boolean' || typeof data.donation !== 'boolean' || (!data.chat && !data.donation))
      return reply(400);
    const state = nonce();
    const verifier = nonce();
    const target = new URL(app.endpoint);
    const params = new URLSearchParams(
      app.params({ clientId, redirect, state, chat: data.chat, donation: data.donation })
    );
    if (app.pkce) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      params.set('code_challenge', encode(new Uint8Array(digest)));
      params.set('code_challenge_method', 'S256');
    }
    target.search = params.toString();
    return reply(200, { url: target.href, state }, cookie(`${state}.${verifier}`));
  }

  if (action !== 'exchange' && action !== 'refresh') return app.action?.(action, data) ?? reply(404);
  const refresh = action === 'refresh';
  const { code, state, refreshToken } = data;
  const value = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find((part) => part.startsWith(`${cookieName}=`))
    ?.slice(cookieName.length + 1);
  const [expected, verifier] = value?.split('.') ?? [];
  if (
    !refresh &&
    (!field(code) || !field(state, 64) || state !== expected || !verifier || !/^[a-zA-Z0-9_-]{43}$/.test(verifier))
  )
    return reply(400, { error: 'state' });
  if (refresh && !field(refreshToken)) return reply(400);
  const grant = refresh ? 'refresh_token' : 'authorization_code';
  const body = app.tokenJson
    ? JSON.stringify(app.tokenJson({ clientId, secret, grant, code, state, refreshToken }))
    : new URLSearchParams({
        grant_type: grant,
        client_id: clientId,
        ...(secret && { client_secret: secret }),
        ...(refresh
          ? { refresh_token: String(refreshToken) }
          : { code: String(code), redirect_uri: redirect, ...(app.pkce && { code_verifier: verifier }) }),
      });
  const { status, data: result } = await providerJson(app.token, {
    method: 'POST',
    headers: { 'Content-Type': app.tokenJson ? 'application/json' : 'application/x-www-form-urlencoded' },
    body,
  });
  const token = result.access_token ?? result.accessToken;
  const renewal = result.refresh_token ?? result.refreshToken;
  const expiresIn = Number(result.expires_in ?? result.expiresIn);
  if (status < 200 || status >= 300 || !field(token)) return providerError(status);
  return reply(
    200,
    {
      clientId,
      accessToken: token,
      ...(field(renewal) && { refreshToken: renewal }),
      ...(Number.isSafeInteger(expiresIn) && expiresIn > 0 && { expiresIn }),
    },
    refresh ? undefined : cookie('')
  );
}
