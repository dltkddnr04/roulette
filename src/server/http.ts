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

export function jsonError(code: string, message: string, status: number): Response {
  return reply(status, { error: code, code, message });
}

export async function readJsonBody(request: Request, maximumBytes: number): Promise<Record<string, unknown> | null> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > maximumBytes) return null;
  try {
    const value: unknown = JSON.parse(await boundedText(request, maximumBytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
