import { connectTwitch as connect } from '../providers/twitchStream';
import { field, type Json, providerJson, reply } from './http';
import { upgradeSocket } from './socket';
import type { BroadcastConnection } from './types';

const SUBSCRIPTIONS = 'https://api.twitch.tv/helix/eventsub/subscriptions';
const VALIDATE = 'https://id.twitch.tv/oauth2/validate';
function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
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
    const validation = await providerJson(VALIDATE, {
      signal: options.signal,
      headers: { Authorization: `OAuth ${accessToken}` },
    });
    if (validation.status !== 200)
      return reply(validation.status === 401 || validation.status === 403 ? validation.status : 502);
    const info = validation.data;
    const scopes = Array.isArray(info.scopes) ? info.scopes : [];
    if (
      info.client_id !== clientId ||
      typeof info.user_id !== 'string' ||
      !/^\d+$/.test(info.user_id) ||
      typeof info.expires_in !== 'number' ||
      !Number.isFinite(info.expires_in) ||
      info.expires_in <= 0
    )
      return reply(401);
    if ((chat && !scopes.includes('user:read:chat')) || (donation && !scopes.includes('bits:read'))) return reply(403);
    if (action === 'validate') return reply(200, { userId: info.user_id, scopes, expiresIn: info.expires_in });
    const condition =
      type === 'channel.chat.message'
        ? { broadcaster_user_id: info.user_id, user_id: info.user_id }
        : { broadcaster_user_id: info.user_id };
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

export function connectTwitch(connection: BroadcastConnection): void {
  let broadcaster = '';
  connect(
    connection,
    async (action, data, signal) => {
      if (action === 'validate') {
        const result = await providerJson(VALIDATE, {
          signal,
          headers: { Authorization: `OAuth ${connection.accessToken}` },
        });
        if (result.status !== 200) return result;
        if (result.data.client_id !== connection.clientId) return { status: 401, data: {} };
        const info = result.data;
        broadcaster = typeof info.user_id === 'string' ? info.user_id : '';
        return { status: 200, data: { userId: info.user_id, scopes: info.scopes, expiresIn: info.expires_in } };
      }
      const condition =
        data.type === 'channel.chat.message'
          ? { broadcaster_user_id: broadcaster, user_id: broadcaster }
          : { broadcaster_user_id: broadcaster };
      return providerJson(SUBSCRIPTIONS, {
        signal,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${connection.accessToken}`,
          'Client-Id': connection.clientId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: data.type,
          version: '1',
          condition,
          transport: { method: 'websocket', session_id: data.sessionId },
        }),
      });
    },
    upgradeSocket
  );
}
