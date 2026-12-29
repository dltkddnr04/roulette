import { oauthService } from './authorization';
import { field, type Json, providerError, providerJson, reply } from './http';

export const chzzk = oauthService('chzzk', {
  endpoint: 'https://chzzk.naver.com/account-interlock',
  token: 'https://openapi.chzzk.naver.com/auth/v1/token',
  params: ({ clientId, redirect, state }) => ({ clientId, redirectUri: redirect, state }),
  tokenJson: ({ clientId, secret, grant, code, state, refreshToken }) => ({
    grantType: grant,
    clientId,
    clientSecret: secret,
    ...(grant === 'refresh_token' ? { refreshToken } : { code, state }),
  }),
});

export async function chzzkSession(action: string, data: Json, signal: AbortSignal): Promise<Response> {
  const { accessToken, sessionKey, event } = data;
  if (!field(accessToken) || !/^[A-Za-z0-9._~+/=-]+$/.test(accessToken)) return reply(400);
  let endpoint = 'https://openapi.chzzk.naver.com/open/v1/sessions/';
  if (action === 'subscribe') {
    if (!field(sessionKey, 256) || (event !== 'chat' && event !== 'donation')) return reply(400);
    endpoint += `events/subscribe/${event}?${new URLSearchParams({ sessionKey })}`;
  } else if (action === 'session') endpoint += 'auth';
  else return reply(404);
  const { status, data: result } = await providerJson(endpoint, {
    signal,
    method: action === 'session' ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
  });
  if (status < 200 || status >= 300) return providerError(status);
  if (action === 'subscribe') return reply(204);
  if (!field(result.url)) return reply(502);
  return reply(200, { url: result.url });
}
