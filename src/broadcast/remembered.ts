import { readLocalStorage, writeLocalStorage } from '../utils/storage';
import { displayPlatforms, isPlatform, type Platform, REMEMBER_SECONDS } from './platforms';

// Display hints only. A badge can appear before the status request finishes,
// but only the server's saved list can trigger a restore.
const badgeKey = (source: Platform) => `mbr_broadcast_badge_${source}`;
const badgeLifetime = REMEMBER_SECONDS * 1000;

function validBadgeHint(value: string | null) {
  const expires = Number(value);
  const now = Date.now();
  return Number.isSafeInteger(expires) && expires > now && expires <= now + badgeLifetime;
}

export function readBadgeHints(): Platform[] {
  return displayPlatforms.filter((source) => validBadgeHint(readLocalStorage(badgeKey(source))));
}

export function rememberBadge(source: Platform) {
  writeLocalStorage(badgeKey(source), String(Date.now() + badgeLifetime));
}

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

export async function platformStatus(
  signal: AbortSignal,
  isCurrent: (source: Platform) => boolean = () => true
): Promise<{ available: Platform[]; saved: Platform[] }> {
  const hints = displayPlatforms.map((source) => [source, readLocalStorage(badgeKey(source))] as const);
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
  const confirmed = Array.isArray(saved) ? saved.filter(isPlatform) : [];
  if (!signal.aborted && Array.isArray(saved)) {
    for (const [source, previous] of hints) {
      // Don't overwrite a newer save or removal while a check is in flight.
      if (!isCurrent(source) || previous !== readLocalStorage(badgeKey(source))) continue;
      if (confirmed.includes(source)) {
        if (!validBadgeHint(previous)) rememberBadge(source);
      } else if (previous !== null) writeLocalStorage(badgeKey(source), null);
    }
  }
  return { available: available.filter(isPlatform), saved: confirmed };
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
  writeLocalStorage(badgeKey(source), null);
  const channel = disconnectChannel();
  channel?.postMessage(source);
  channel?.close();
  return true;
}
