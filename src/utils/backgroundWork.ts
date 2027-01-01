/** Background jobs must be cancellable even when a host lacks the native
 * cancel operation or delivers a callback already queued for execution. */
export function scheduleBackgroundWork(
  callback: () => void,
  fallbackDelay = 16,
  fallback: 'paint' | 'timer' = 'paint'
): () => void {
  let pending = true;
  let release: () => void;
  const run = () => {
    if (!pending) return;
    pending = false;
    callback();
  };
  const cancel = () => {
    if (!pending) return;
    pending = false;
    try {
      release();
    } catch {
      // The pending flag still prevents a late callback from taking effect.
    }
  };
  const timer = (delay: number) => {
    if (!pending) return;
    const id = setTimeout(run, delay);
    release = () => clearTimeout(id);
  };
  if (typeof globalThis.requestIdleCallback === 'function') {
    try {
      const handle = globalThis.requestIdleCallback(run, { timeout: 1000 });
      release = () => globalThis.cancelIdleCallback?.(handle);
      return cancel;
    } catch {
      // Some restricted hosts expose optional scheduling APIs but reject calls.
    }
  }
  if (fallback === 'paint' && typeof globalThis.requestAnimationFrame === 'function') {
    try {
      const frame = globalThis.requestAnimationFrame(() => timer(0));
      release = () => globalThis.cancelAnimationFrame?.(frame);
      return cancel;
    } catch {
      // Use the timer if frame callbacks are unavailable.
    }
  }
  timer(fallbackDelay);
  return cancel;
}
