// Dense races may use otherwise idle time after paint. Shorter slots are
// reserved for browser work. The synchronous solver remains authoritative.
const MIN_IDLE_MARBLES = 256;
const MIN_IDLE_MS = 3;
const TARGET_FRAME_MS = 1000 / 120;

/** Owns at most one frame and one optional lookahead. No per-frame closures. */
export class FrameScheduler {
  private frame: number | null = null;
  private idle: number | null = null;
  private disposed = false;
  private idleUnavailable = false;
  private generation = 0;
  private nextFrameTime = 0;

  constructor(
    private readonly draw: FrameRequestCallback,
    private readonly prepare: (generation: number) => void
  ) {}

  request(): void {
    if (!this.disposed && this.frame === null) this.frame = window.requestAnimationFrame(this.onFrame);
  }

  private readonly onFrame = (time: number) => {
    this.frame = null;
    if (!this.disposed) this.draw(time);
  };

  offerPhysics(time: number, delta: number, count: number, generation: number): void {
    if (
      count < MIN_IDLE_MARBLES ||
      delta <= 0 ||
      delta > 1000 / 90 ||
      this.disposed ||
      this.idle !== null ||
      this.idleUnavailable ||
      typeof window.requestIdleCallback !== 'function'
    )
      return;

    this.generation = generation;
    this.nextFrameTime = time + Math.min(TARGET_FRAME_MS, delta);
    try {
      this.idle = window.requestIdleCallback(this.onIdle);
    } catch {
      // A restricted environment may expose the API but reject scheduling.
      this.idleUnavailable = true;
    }
  }

  private readonly onIdle = (deadline: IdleDeadline) => {
    this.idle = null;
    if (this.disposed || document.hidden) return;
    if (Math.min(deadline.timeRemaining(), this.nextFrameTime - performance.now()) < MIN_IDLE_MS) return;
    this.prepare(this.generation);
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // A refused cancellation must not interrupt teardown of the other
    // callback or the world. Both callbacks also check disposed on entry.
    try {
      if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    } catch {}
    try {
      if (this.idle !== null) window.cancelIdleCallback?.(this.idle);
    } catch {}
    this.frame = this.idle = null;
  }
}
