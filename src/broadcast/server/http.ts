import { boundedText, reply } from '../../server/http';

export { boundedText, reply } from '../../server/http';
export type Json = Record<string, unknown>;

export function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

export function field(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\p{Cc}]/u.test(value);
}

/** Never relay raw provider responses or follow redirects with credentials. */
export async function providerJson(url: string, init: RequestInit): Promise<{ status: number; data: Json }> {
  const timeout = AbortSignal.timeout(12000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(url, { ...init, redirect: 'error', cache: 'no-store', signal });
  const text = await boundedText(response, 64 * 1024);
  const result = response.ok && text ? object(JSON.parse(text)) : {};
  const status = typeof result.code === 'number' && result.code >= 400 ? result.code : response.status;
  return { status, data: object(result.content ?? result) };
}

export function providerError(status: number): Response {
  if (status === 401 || status === 400) return reply(401, { error: 'auth' });
  if (status === 403) return reply(403, { error: 'permission' });
  if (status === 429) return reply(429, { error: 'limited' });
  return reply(502, { error: 'network' });
}
