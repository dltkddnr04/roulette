/** Schedule speculative work after paint, with cancellation at every fallback. */
export function scheduleBackgroundWork(callback: () => void, fallbackDelay = 16): () => void {
  const scope = globalThis as typeof globalThis & {
    requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
    requestAnimationFrame?: (callback: () => void) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  if (typeof scope.requestIdleCallback === 'function') {
    const handle = scope.requestIdleCallback(callback, { timeout: 1000 });
    return () => scope.cancelIdleCallback?.(handle);
  }
  if (typeof scope.requestAnimationFrame === 'function') {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const frame = scope.requestAnimationFrame(() => {
      timer = setTimeout(callback, 0);
    });
    return () => {
      scope.cancelAnimationFrame?.(frame);
      if (timer !== null) clearTimeout(timer);
    };
  }
  const timer = setTimeout(callback, fallbackDelay);
  return () => clearTimeout(timer);
}
