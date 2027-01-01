const FAIRNESS_ACTIVE_DRAW_LOCK_NAME = 'marble-roulette-fairness-active-draw-v1';
export type FairnessDrawOwnership = {
  release: () => void;
  released: Promise<void>;
  isActive: () => boolean;
};

type FairnessDrawLockManager = {
  request: (
    name: string,
    options: { mode: 'exclusive'; ifAvailable: true } | { mode: 'exclusive'; signal: AbortSignal },
    callback: (lock: object | null) => Promise<void>
  ) => Promise<unknown>;
};

export type FairnessDrawLockResult =
  | { status: 'acquired'; ownership: FairnessDrawOwnership }
  | { status: 'busy' | 'unsupported' | 'error'; error?: unknown };

// A Web Lock is released only when its outer request resolves. An in-memory
// owner has no external manager, so its release request is also completion.
function createOwnership(released?: Promise<void>) {
  let active = true;
  let notify!: () => void;
  const requested = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const ownership: FairnessDrawOwnership = {
    release() {
      if (!active) return;
      active = false;
      notify();
    },
    released: released ?? requested,
    isActive: () => active,
  };
  return { ownership, requested };
}

// Edits and new starts fail fast. A result already produced by the physics
// engine may queue behind the active draw, with cancellation on shutdown.
export function acquireFairnessDrawLock(wait?: AbortSignal): Promise<FairnessDrawLockResult> {
  // The coordinator is also exercised by the Node-based pure logic harness,
  // where there is no document to coordinate with. Keep that environment
  // local while requiring the origin lock in real browser documents.
  if (typeof window === 'undefined') {
    return Promise.resolve({ status: 'acquired', ownership: createOwnership().ownership });
  }
  if (typeof navigator === 'undefined') return Promise.resolve({ status: 'unsupported' });
  const lockManager = (navigator as Navigator & { locks?: FairnessDrawLockManager }).locks;
  if (!lockManager) return Promise.resolve({ status: 'unsupported' });

  return new Promise<FairnessDrawLockResult>((resolve) => {
    let settled = false;
    let resolveReleased!: () => void;
    const released = new Promise<void>((resolve) => {
      resolveReleased = resolve;
    });
    const { ownership, requested } = createOwnership(released);
    const settle = (result: FairnessDrawLockResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let request: Promise<unknown>;
    try {
      request = lockManager.request(
        FAIRNESS_ACTIVE_DRAW_LOCK_NAME,
        wait ? { mode: 'exclusive', signal: wait } : { mode: 'exclusive', ifAvailable: true },
        async (lock) => {
          if (!lock) {
            settle({ status: 'busy' });
            return;
          }
          settle({ status: 'acquired', ownership });
          // Resolving the inner promise only lets the callback return. The
          // browser releases the actual Web Lock after this callback returns;
          // callers await ownership.released for that outer completion.
          await requested;
        }
      );
    } catch (error) {
      settle({ status: 'error', error });
      return;
    }
    void request.then(
      () => {
        if (!settled) settle({ status: 'busy' });
        resolveReleased();
      },
      (error: unknown) => {
        if (!settled) settle({ status: 'error', error });
        else ownership.release();
        resolveReleased();
      }
    );
  });
}

export async function waitForFairnessDrawLock(
  local: FairnessDrawOwnership | null,
  signal: AbortSignal
): Promise<FairnessDrawOwnership | null> {
  if (local && typeof window === 'undefined') await local.released;
  if (signal.aborted) return null;
  const result = await acquireFairnessDrawLock(signal);
  if (result.status !== 'acquired') return null;
  if (!signal.aborted) return result.ownership;
  // A grant can race disposal between the browser callback and this continuation.
  result.ownership.release();
  await result.ownership.released;
  return null;
}

export function supportsFairnessDrawLock(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof navigator === 'undefined') return false;
  return Boolean((navigator as Navigator & { locks?: FairnessDrawLockManager }).locks);
}
