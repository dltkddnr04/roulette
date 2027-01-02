import { field, type Json, providerJson, reply } from './http';
import type { BroadcastConnection } from './types';

const SUBSCRIPTIONS = 'https://api.twitch.tv/helix/eventsub/subscriptions';
const VALIDATE = 'https://id.twitch.tv/oauth2/validate';
function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}
type Identity = { userId: string; scopes: string[]; expiresIn: number };
type CachedIdentity = {
  identity: Identity;
  until: number;
  clientId: string;
  accessToken: string;
  chat: boolean;
  donation: boolean;
};
const identities = new WeakMap<BroadcastConnection, CachedIdentity>();

async function validateIdentity(options: BroadcastConnection, force: boolean): Promise<Identity | number> {
  const { clientId, accessToken, chat, donation } = options;
  const cached = identities.get(options);
  if (
    !force &&
    cached &&
    cached.until > Date.now() &&
    cached.clientId === clientId &&
    cached.accessToken === accessToken &&
    cached.chat === chat &&
    cached.donation === donation
  )
    return cached.identity;
  identities.delete(options);
  const result = await providerJson(VALIDATE, {
    signal: options.signal,
    headers: { Authorization: `OAuth ${accessToken}` },
  });
  if (result.status !== 200) return result.status === 401 || result.status === 403 ? result.status : 502;
  const info = result.data;
  if (
    info.client_id !== clientId ||
    typeof info.user_id !== 'string' ||
    !/^\d+$/.test(info.user_id) ||
    typeof info.expires_in !== 'number' ||
    !Number.isFinite(info.expires_in) ||
    info.expires_in <= 0
  )
    return 401;
  const scopes = Array.isArray(info.scopes)
    ? info.scopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  if ((chat && !scopes.includes('user:read:chat')) || (donation && !scopes.includes('bits:read'))) return 403;
  const identity = {
    userId: info.user_id,
    scopes: scopes.filter((scope) => scope === 'user:read:chat' || scope === 'bits:read'),
    expiresIn: info.expires_in,
  };
  identities.set(options, {
    identity,
    until: Date.now() + Math.min(60_000, info.expires_in * 1000),
    clientId,
    accessToken,
    chat,
    donation,
  });
  return identity;
}

/** One-shot provider operations. All identity and credentials come from the server connection. */
export async function twitchRpc(options: BroadcastConnection, action: string, data: Json): Promise<Response> {
  const { clientId, accessToken, chat, donation } = options;
  if (!field(clientId) || !field(accessToken) || (!chat && !donation)) return reply(401);
  if (action !== 'validate' && action !== 'subscribe') return reply(404);
  const sessionId = data.sessionId;
  const type = data.type;
  if (
    action === 'subscribe' &&
    (!id(sessionId) || !((type === 'channel.chat.message' && chat) || (type === 'channel.cheer' && donation)))
  )
    return reply(400);
  try {
    const identity = await validateIdentity(options, action === 'validate');
    if (typeof identity === 'number') return reply(identity);
    if (action === 'validate') return reply(200, identity);
    const condition =
      type === 'channel.chat.message'
        ? { broadcaster_user_id: identity.userId, user_id: identity.userId }
        : { broadcaster_user_id: identity.userId };
    const result = await providerJson(SUBSCRIPTIONS, {
      signal: options.signal,
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Client-Id': clientId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type,
        version: '1',
        condition,
        transport: { method: 'websocket', session_id: sessionId },
      }),
    });
    return reply(
      result.status >= 200 && result.status < 300
        ? 204
        : result.status >= 400 && result.status <= 599
          ? result.status
          : 502
    );
  } catch {
    return reply(502);
  }
}
