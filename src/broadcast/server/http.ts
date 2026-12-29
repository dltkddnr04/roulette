export type Json = Record<string, unknown>;

export function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

export function field(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\p{Cc}]/u.test(value);
}

export function reply(status: number, body?: unknown, cookie?: string): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  if (cookie) headers.set('set-cookie', cookie);
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
}

export async function boundedText(message: Request | Response, limit: number): Promise<string> {
  const reader = message.body?.getReader();
  if (!reader) return '';
  let size = 0;
  let text = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw new Error('Message too large');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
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
