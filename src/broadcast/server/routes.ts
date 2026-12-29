import { isValidRoomCode } from '../../sharedRoomProtocol';
import type { Env } from '../../worker';
import { isPlatform, type Platform, platformIds } from '../platforms';
import type { PlatformService } from './authorization';
import { chzzk } from './chzzk';
import { boundedText, object, reply } from './http';
import { soop } from './soop';
import { toonation } from './toonation';
import { twitch } from './twitch';

const services: Record<Platform, PlatformService> = { twitch, chzzk, soop, toonation };

export async function broadcastRoute(request: Request, env: Env, url: URL): Promise<Response> {
  const callback = /^\/api\/broadcast\/([a-z]+)\/callback$/.exec(url.pathname);
  if (callback && request.method === 'GET' && isPlatform(callback[1])) {
    return services[callback[1]].callback?.() ?? reply(404);
  }
  if (url.pathname === '/api/broadcast/platforms' && request.method === 'GET') {
    return reply(200, { available: platformIds.filter((id) => services[id].registered(env)) });
  }
  const path = /^\/api\/rooms\/([^/]+)\/broadcast\/([a-z]+)\/([a-z]+)$/.exec(url.pathname);
  if (!path || !isValidRoomCode(path[1]) || !isPlatform(path[2])) return reply(404);
  if (request.method !== 'POST') return reply(405);
  const authorization = request.headers.get('authorization');
  if (
    !authorization ||
    !/^Bearer [A-Za-z0-9_-]{1,256}$/.test(authorization) ||
    request.headers.get('origin') !== url.origin ||
    request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json'
  )
    return reply(403);
  const [, code, provider, action] = path;
  try {
    const room = env.ROOMS.getByName(code);
    const host = await room.fetch(
      new Request(new URL('/internal/host', url), {
        method: 'POST',
        headers: { authorization },
      })
    );
    if (host.status !== 204) return reply(403, { error: 'host' });
    let input;
    try {
      input = object(JSON.parse(await boundedText(request, 16384)));
    } catch {
      return reply(400);
    }
    return await services[provider].handle(request, env, action, input);
  } catch {
    // Provider errors can contain URL credentials or raw API bodies.
    return reply(502, { error: 'network' });
  }
}
