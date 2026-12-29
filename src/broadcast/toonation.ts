import type { BroadcastConnection, BroadcastRequest } from './types';

/** The private overlay URL goes in a host-only POST body, never a query parameter. */
export async function connectToonation(options: BroadcastConnection, api: BroadcastRequest): Promise<void> {
  const { signal, onError } = options;
  const response = await api('listen', { url: options.accessToken }, signal);
  if (signal.aborted) return;
  if (!response.ok || !response.body) {
    onError(
      response.status === 422 || response.status === 400
        ? 'overlay'
        : response.status === 403
          ? 'permission'
          : 'network'
    );
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let ready = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      clearTimeout(watchdog);
      watchdog = setTimeout(close, 45000);
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n');
      buffer = frames.pop() ?? '';
      if (buffer.length > 16384) break;
      for (const frame of frames) {
        if (signal.aborted) return;
        const event = JSON.parse(frame);
        if (event.type === 'denied') {
          onError('permission');
          return;
        }
        if (event.type === 'ready' && !ready) {
          ready = true;
          options.onReady();
        }
        if (
          event.type === 'donation' &&
          ready &&
          options.donation &&
          typeof event.userId === 'string' &&
          typeof event.eventId === 'string' &&
          typeof event.displayName === 'string' &&
          Number.isSafeInteger(event.amount) &&
          event.amount > 0
        )
          options.onEvent(event);
      }
    }
    if (!signal.aborted) onError('network');
  } finally {
    clearTimeout(watchdog);
    signal.removeEventListener('abort', close);
    close();
  }
}
