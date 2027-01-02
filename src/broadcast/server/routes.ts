import { readJsonBody } from '../../server/http';
import { isValidRoomCode } from '../../sharedRoomProtocol';
import type { Env } from '../../worker';
import { validLinkId } from '../control';
import { isPlatform, type Platform, platformIds, platforms } from '../platforms';
import { type BroadcastBindings, loginCookie, nonce, type OAuthProvider, type OAuthService } from './authorization';
import { chzzk } from './chzzk';
import { object, reply } from './http';
import { readSavedCookie, savedCookie, vaultFor } from './saved';
import { soop } from './soop';
import { twitch } from './twitch';

export const oauth: Record<OAuthProvider, OAuthService> = { twitch, chzzk, soop };
export function isOAuth(name: unknown): name is OAuthProvider {
  return isPlatform(name) && platforms[name].auth === 'oauth';
}

export function allowedOrigin(url: URL, env: BroadcastBindings): boolean {
  if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return true;
  return url.protocol === 'https:' && url.origin === env.BROADCAST_ORIGIN;
}

// This document uses no values from the callback URL. Only locally generated
// nonces can be embedded in the script. The popup's own tab must match, too.
function popup(provider: OAuthProvider, secure: boolean, data: Record<string, unknown>) {
  const opaque = (value: unknown) => (typeof value === 'string' && /^[\w-]{43}$/.test(value) ? value : null);
  const state = opaque(data.state);
  const ticket = opaque(data.ticket);
  const tag = nonce();
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Marble Roulette</title></head>
<body>Marble Roulette<script nonce="${tag}">
history.replaceState(null,'',location.pathname);
const source='${provider}',key='roulette-oauth-'+source;
let expected;
try {expected=sessionStorage.getItem(key);sessionStorage.removeItem(key);} catch {}
if (expected) {
  const message={type:'roulette-oauth',source,state:expected,ticket:expected===${JSON.stringify(state)} ? ${JSON.stringify(ticket)} : null};
  if (window.opener) window.opener.postMessage(message,location.origin);
  if ('BroadcastChannel' in window) {
    const channel=new BroadcastChannel(key+'-'+expected);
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
      'set-cookie': loginCookie(provider, secure),
    },
  });
}

async function receiveCallback(request: Request, url: URL, env: Env, provider: OAuthProvider) {
  const name = `mr_oauth_${provider}=`;
  const cookie = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find((part) => part.startsWith(name))
    ?.slice(name.length);
  const [code, proof, extra] = cookie?.split('.') ?? [];
  let data = {};
  if (isValidRoomCode(code) && /^[\w-]{43}$/.test(proof ?? '') && extra === undefined && url.search.length <= 8192) {
    const args = url.searchParams;
    const response = await env.ROOMS.getByName(code).fetch(
      new Request(new URL(`/internal/broadcast/${provider}/callback`, url), {
        method: 'POST',
        body: JSON.stringify({
          proof,
          state: args.getAll('state').length > 1 ? '' : args.get('state'),
          code: !args.has('error') && args.getAll('code').length === 1 ? args.get('code') : null,
        }),
      })
    );
    if (response.ok) data = object(await response.json());
  }
  return popup(provider, url.protocol === 'https:', data);
}

async function platformAvailability(request: Request, env: Env, url: URL): Promise<Response> {
  const trusted = allowedOrigin(url, env);
  const secure = url.protocol === 'https:';
  const available = platformIds.filter((id) => !isOAuth(id) || (trusted && oauth[id].registered(env)));
  if (!trusted || request.headers.get('x-broadcast-status') !== 'saved') return reply(200, { available });
  const results = await Promise.all(
    platformIds.map(async (source) => {
      const proof = readSavedCookie(request, source, secure);
      if (!proof) return;
      try {
        return await (await vaultFor(env, source, proof)).present();
      } catch {
        // A transient storage failure must not discard the browser proof.
        return true;
      }
    })
  );
  const response = reply(200, { available, saved: platformIds.filter((_, index) => results[index]) });
  results.forEach((valid, index) => {
    if (valid === false) response.headers.append('Set-Cookie', savedCookie(platformIds[index], secure));
  });
  return response;
}

async function forgetPlatform(request: Request, env: Env, url: URL, source: Platform): Promise<Response> {
  const secure = url.protocol === 'https:';
  if (request.method !== 'POST') return reply(405);
  if (request.headers.get('origin') !== url.origin || request.headers.get('x-broadcast-status') !== 'forget')
    return reply(403);
  const secret = readSavedCookie(request, source, secure);
  try {
    if (secret) await (await vaultFor(env, source, secret)).forget();
    return reply(204, undefined, savedCookie(source, secure));
  } catch {
    return reply(502, { error: 'network' });
  }
}

async function hostBroadcastRequest(request: Request, env: Env, url: URL): Promise<Response> {
  const secure = url.protocol === 'https:';
  // Only the current authenticated host may bind a remembered login. No
  // public route returns a token or makes a provider request on its own.
  const path = /^\/api\/rooms\/([^/]+)\/broadcast\/([a-z]+)\/(authorize|remember|restore|photo)$/.exec(url.pathname);
  if (!path || !isValidRoomCode(path[1]) || !isPlatform(path[2])) return reply(404);
  const [, code, provider, action] = path;
  if (action === 'authorize' && !isOAuth(provider)) return reply(404);
  if (request.method !== 'POST') return reply(405);
  const authorization = request.headers.get('authorization');
  const tab = request.headers.get('x-room-session');
  if (
    !authorization ||
    !/^Bearer [A-Za-z0-9_-]{1,256}$/.test(authorization) ||
    !validLinkId(tab) ||
    request.headers.get('origin') !== url.origin ||
    request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json'
  )
    return reply(403);
  const input = await readJsonBody(request, 2048);
  if (!input) return reply(400);
  const { id, chat, donation, settings } = input;
  const proof = action === 'authorize' || action === 'photo' ? undefined : readSavedCookie(request, provider, secure);
  if (action === 'restore' && !proof) return reply(401);
  try {
    return await env.ROOMS.getByName(code).fetch(
      new Request(new URL(`/internal/broadcast/${provider}/${action}`, url), {
        method: 'POST',
        headers: { authorization, 'X-Room-Session': tab },
        body: JSON.stringify(
          action === 'photo'
            ? { id, roundId: input.roundId }
            : action === 'authorize'
              ? { id, chat, donation }
              : { id, settings, proof }
        ),
      })
    );
  } catch {
    return reply(502, { error: 'network' });
  }
}

export async function broadcastRoute(request: Request, env: Env, url: URL): Promise<Response> {
  const trusted = allowedOrigin(url, env);
  if (url.pathname === '/api/broadcast/platforms' && request.method === 'GET')
    return platformAvailability(request, env, url);
  if (!trusted) return reply(403);
  const callback = /^\/api\/broadcast\/([a-z]+)\/callback$/.exec(url.pathname);
  if (callback && request.method === 'GET' && isOAuth(callback[1])) {
    try {
      return await receiveCallback(request, url, env, callback[1]);
    } catch {
      return popup(callback[1], url.protocol === 'https:', {});
    }
  }
  const forget = /^\/api\/broadcast\/([a-z]+)\/forget$/.exec(url.pathname);
  if (forget && isPlatform(forget[1])) return forgetPlatform(request, env, url, forget[1]);
  return hostBroadcastRequest(request, env, url);
}
