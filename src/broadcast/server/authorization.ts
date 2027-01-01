import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import { validLinkId } from '../control';
import type { Platform, platforms } from '../platforms';
import { field, type Json, providerJson, reply } from './http';
import type { BroadcastVault } from './vault';

export type OAuthProvider = { [K in Platform]: (typeof platforms)[K]['auth'] extends 'oauth' ? K : never }[Platform];
type Prefix = Uppercase<OAuthProvider>;
export type BroadcastBindings = Partial<Record<`${Prefix}_CLIENT_${'ID' | 'SECRET'}`, string>> & {
  BROADCAST_ORIGIN?: string;
  BROADCAST_VAULT?: DurableObjectNamespace<BroadcastVault>;
};

export type Credentials = {
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
};

export class GrantError extends Error {
  constructor(readonly reason: 'unconfigured' | 'permission' | 'auth' | 'network') {
    super(reason);
  }
}

interface Registration {
  endpoint: string;
  token: string;
  pkce?: boolean;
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
    code?: string;
    state?: string;
    refreshToken?: string;
  }): Json;
}

type Client = { clientId: string; secret?: string };
type AuthCode = { code: string; verifier: string; state: string; redirect: string };

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function nonce(): string {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}

export function matches(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let different = 0;
  for (let i = 0; i < left.length; i++) different |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return different === 0;
}

export function oauthService(id: OAuthProvider, app: Registration) {
  const prefix = id.toUpperCase() as Prefix;
  function registration(env: BroadcastBindings): Client | null {
    const clientId = env[`${prefix}_CLIENT_ID`];
    const secret = env[`${prefix}_CLIENT_SECRET`] || undefined;
    if (!field(clientId) || (!app.pkce && !field(secret))) return null;
    return { clientId, secret };
  }

  return {
    id,
    app,
    registration,
    registered: (env: BroadcastBindings) => registration(env) !== null,
    async exchange(
      env: BroadcastBindings,
      grant: AuthCode | { refreshToken: string },
      signal: AbortSignal
    ): Promise<Credentials> {
      const client = registration(env);
      if (!client) throw new GrantError('unconfigured');
      const { clientId, secret } = client;
      const refresh = 'refreshToken' in grant;
      const grantType = refresh ? 'refresh_token' : 'authorization_code';
      const body = app.tokenJson
        ? JSON.stringify(app.tokenJson({ clientId, secret, grant: grantType, ...grant }))
        : new URLSearchParams({
            grant_type: grantType,
            client_id: clientId,
            ...(secret && { client_secret: secret }),
            ...(refresh
              ? { refresh_token: grant.refreshToken }
              : { code: grant.code, redirect_uri: grant.redirect, ...(app.pkce && { code_verifier: grant.verifier }) }),
          });
      const { status, data } = await providerJson(app.token, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': app.tokenJson ? 'application/json' : 'application/x-www-form-urlencoded' },
        body,
      });
      const token = data.access_token ?? data.accessToken;
      const renewal = data.refresh_token ?? data.refreshToken;
      const expiresIn = Number(data.expires_in ?? data.expiresIn);
      if (status === 403) throw new GrantError('permission');
      if (status >= 500 || status === 429) throw new GrantError('network');
      if (status < 200 || status >= 300 || !field(token)) throw new GrantError('auth');
      return {
        clientId,
        accessToken: token,
        ...(field(renewal) && { refreshToken: renewal }),
        ...(Number.isSafeInteger(expiresIn) && expiresIn > 0 && { expiresIn }),
      };
    },
  };
}

export type OAuthService = ReturnType<typeof oauthService>;

export function callbackPath(provider: OAuthProvider): string {
  return `/api/broadcast/${provider}/callback`;
}

export function loginCookie(provider: OAuthProvider, secure: boolean, value = ''): string {
  return `mr_oauth_${provider}=${value}; Path=${callbackPath(provider)}; HttpOnly; SameSite=Lax; Max-Age=${value ? 300 : 0}${secure ? '; Secure' : ''}`;
}

type Pending = {
  id: string;
  state: string;
  proof: string;
  verifier: string;
  redirect: string;
  chat: boolean;
  donation: boolean;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  received?: { ticket: string; code: string };
};

/** Per room and host tab. One pending grant per provider, never persisted. */
export class PendingGrants {
  private readonly pending = new Map<OAuthProvider, Pending>();

  async begin(
    service: OAuthService,
    env: BroadcastBindings,
    room: string,
    origin: string,
    input: Json
  ): Promise<Response> {
    const { id, chat, donation } = input;
    if (!validLinkId(id) || typeof chat !== 'boolean' || typeof donation !== 'boolean' || !(chat || donation))
      return reply(400);
    const client = service.registration(env);
    if (!client) return reply(503, { error: 'unconfigured' });
    const { app, id: source } = service;
    this.cancel(source);
    const state = nonce();
    const verifier = nonce();
    const proof = nonce();
    const redirect = origin + callbackPath(source);
    const grant: Pending = {
      id,
      state,
      proof,
      verifier,
      redirect,
      chat,
      donation,
      deadline: Date.now() + 300000,
      timer: setTimeout(() => this.cancel(source, id), 300000),
    };
    this.pending.set(source, grant);
    const target = new URL(app.endpoint);
    const params = new URLSearchParams(app.params({ clientId: client.clientId, redirect, state, chat, donation }));
    if (app.pkce) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      if (this.pending.get(source) !== grant) return reply(409);
      params.set('code_challenge', encode(new Uint8Array(digest)));
      params.set('code_challenge_method', 'S256');
    }
    target.search = params.toString();
    return reply(
      200,
      { url: target.href, state },
      loginCookie(source, origin.startsWith('https:'), `${room}.${proof}`)
    );
  }

  // The HTTP callback deposits only an authorization code, and cannot start
  // a session on its own. The initiating host must redeem the opaque ticket
  // over the authenticated room socket.
  receive(service: OAuthService, input: Json, origin: string): { state: string; ticket?: string } | null {
    const grant = this.pending.get(service.id);
    if (
      !grant ||
      grant.received ||
      grant.deadline <= Date.now() ||
      grant.redirect !== origin + callbackPath(service.id) ||
      !field(input.proof, 43) ||
      !matches(grant.proof, input.proof)
    )
      return null;
    const stateOK = field(input.state, 43) && matches(grant.state, input.state);
    const { state } = grant;
    if (!stateOK || !field(input.code)) {
      this.cancel(service.id);
      return { state };
    }
    const ticket = nonce();
    grant.received = { ticket, code: input.code };
    grant.deadline = Math.min(grant.deadline, Date.now() + 30000);
    clearTimeout(grant.timer);
    grant.timer = setTimeout(() => this.cancel(service.id, grant.id), 30000);
    return { state, ticket };
  }

  take(source: OAuthProvider, id: string, ticket: string, chat: boolean, donation: boolean): AuthCode | null {
    const grant = this.pending.get(source);
    if (
      !grant ||
      grant.id !== id ||
      !grant.received ||
      !matches(grant.received.ticket, ticket) ||
      grant.chat !== chat ||
      grant.donation !== donation ||
      Date.now() >= grant.deadline
    )
      return null;
    this.cancel(source);
    return { code: grant.received.code, state: grant.state, verifier: grant.verifier, redirect: grant.redirect };
  }

  cancel(source: OAuthProvider, id?: string) {
    const pending = this.pending.get(source);
    if (!pending || (id && id !== pending.id)) return;
    clearTimeout(pending.timer);
    this.pending.delete(source);
  }

  clear() {
    for (const source of this.pending.keys()) this.cancel(source);
  }
}
