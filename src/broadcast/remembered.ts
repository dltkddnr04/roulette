import { isPlatform, type Platform } from './platforms';

// Notify other open host tabs without sharing room IDs, cookies or grants.
// A browser that blocks inter-tab messaging can still delete the saved login.
function disconnectChannel() {
  if (typeof window === 'undefined') return;
  try {
    return new BroadcastChannel('roulette-platform-disconnect');
  } catch {
    return;
  }
}

export function onPlatformDisconnect(signal: AbortSignal, handle: (source: Platform) => void) {
  if (signal.aborted) return;
  const channel = disconnectChannel();
  if (!channel) return;
  channel.onmessage = ({ data }) => {
    if (!signal.aborted && isPlatform(data)) handle(data);
  };
  signal.addEventListener('abort', () => channel.close(), { once: true });
}

export async function platformStatus(signal: AbortSignal): Promise<{ available: Platform[]; saved: Platform[] }> {
  const response = await fetch('/api/broadcast/platforms', {
    cache: 'no-store',
    mode: 'same-origin',
    redirect: 'error',
    headers: { 'X-Broadcast-Status': 'saved' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!response.ok) throw new Error('Platform status unavailable');
  const { available, saved } = await response.json();
  if (!Array.isArray(available)) throw new Error('Platform status unavailable');
  return { available: available.filter(isPlatform), saved: Array.isArray(saved) ? saved.filter(isPlatform) : [] };
}

export async function forgetPlatform(source: Platform): Promise<boolean> {
  try {
    const response = await fetch(`/api/broadcast/${source}/forget`, {
      method: 'POST',
      headers: { 'X-Broadcast-Status': 'forget' },
      redirect: 'error',
      mode: 'same-origin',
      cache: 'no-store',
      keepalive: true,
      signal: AbortSignal.timeout(18000),
    });
    if (!response.ok) return false;
  } catch {
    return false;
  }
  const channel = disconnectChannel();
  channel?.postMessage(source);
  channel?.close();
  return true;
}
