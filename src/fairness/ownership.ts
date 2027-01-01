const FAIRNESS_ACTIVE_DRAW_LOCK_NAME = 'marble-roulette-fairness-active-draw-v1';
export type FairnessDrawOwnership = {
  release: () => void;
  released: Promise<void>;
  isActive: () => boolean;
};

type FairnessDrawLockManager = {
  request: (
    name: string,
    options: { mode: 'exclusive'; ifAvailable: true },
    callback: (lock: object | null) => Promise<void>
  ) => Promise<unknown>;
};

export type FairnessDrawLockResult =
  | { status: 'acquired'; ownership: FairnessDrawOwnership }
  | { status: 'busy' | 'unsupported' | 'error'; error?: unknown };

export function acquireFairnessDrawLock(): Promise<FairnessDrawLockResult> {
  // The coordinator is also exercised by the Node-based pure logic harness,
  // where there is no document to coordinate with. Keep that environment
  // local while requiring the origin lock in real browser documents.
  if (typeof window === 'undefined') {
    let released = false;
    return Promise.resolve({
      status: 'acquired',
      ownership: {
        release: () => {
          released = true;
        },
        released: Promise.resolve(),
        isActive: () => !released,
      },
    });
  }
  if (typeof navigator === 'undefined') return Promise.resolve({ status: 'unsupported' });
  const lockManager = (navigator as Navigator & { locks?: FairnessDrawLockManager }).locks;
  if (!lockManager) return Promise.resolve({ status: 'unsupported' });

  return new Promise<FairnessDrawLockResult>((resolve) => {
    let settled = false;
    let releaseRequested = false;
    let resolveReleaseRequested: () => void = () => {};
    let resolveReleased: () => void = () => {};
    const releaseRequestedPromise = new Promise<void>((resolveRequest) => {
      resolveReleaseRequested = resolveRequest;
    });
    const releasedPromise = new Promise<void>((resolveComplete) => {
      resolveReleased = resolveComplete;
    });
    const ownership: FairnessDrawOwnership = {
      release: () => {
        if (releaseRequested) return;
        releaseRequested = true;
        resolveReleaseRequested();
      },
      released: releasedPromise,
      isActive: () => !releaseRequested,
    };
    const settle = (result: FairnessDrawLockResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let request: Promise<unknown>;
    try {
      request = lockManager.request(
        FAIRNESS_ACTIVE_DRAW_LOCK_NAME,
        { mode: 'exclusive', ifAvailable: true },
        async (lock) => {
          if (!lock) {
            settle({ status: 'busy' });
            return;
          }
          settle({ status: 'acquired', ownership });
          // Resolving the inner promise only lets the callback return. The
          // browser releases the actual Web Lock after this callback returns;
          // callers await ownership.released for that outer completion.
          await releaseRequestedPromise;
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

export function supportsFairnessDrawLock(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof navigator === 'undefined') return false;
  return Boolean((navigator as Navigator & { locks?: FairnessDrawLockManager }).locks);
}
