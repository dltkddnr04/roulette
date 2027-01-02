import type { Platform } from '../platforms';
import { openAuxiliary } from './auxiliary';
import type { BroadcastConnection, BroadcastEvent } from './types';

type Options = Pick<BroadcastConnection, 'accessToken' | 'clientId' | 'chat' | 'donation' | 'includeVideo'>;

/** Each browser epoch has an ordered visibility stream. Only one leg may
 * admit unkeyed deliveries. Keep the previous owner until the next is live. */
export class HybridReceiver {
  private serial = 0;
  private hidden = false;
  private owner = false;
  private task?: AbortController;
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  constructor(
    private source: Platform,
    private options: (renew: boolean) => Promise<Options>,
    private admit: (event: BroadcastEvent) => void,
    private flush: () => Promise<void>,
    private connect = openAuxiliary
  ) {}
  get serverOwns() {
    return this.owner;
  }
  get background() {
    return this.hidden;
  }
  resetEpoch() {
    this.serial = 0;
  }
  visibility(serial: number, hidden: boolean) {
    if (serial <= this.serial) return;
    this.serial = serial;
    this.hidden = hidden;
    if (hidden) this.ensure();
    else if (!this.owner) this.stop();
  }
  watchdog(active: boolean) {
    this.hidden = active;
    if (active) this.ensure();
    else this.stop();
  }
  async healthy(serial: number) {
    if (this.hidden || serial !== this.serial || !this.owner) return;
    const task = this.task;
    await this.flush();
    if (!this.hidden && serial === this.serial && task === this.task) this.stop();
  }
  private ensure(renew = false) {
    if (this.task || this.retry || !this.hidden) return;
    const task = (this.task = new AbortController());
    const signal = task.signal;
    const deadline = setTimeout(() => fail('network'), 30000);
    signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
    const fail = (reason: string) => {
      if (signal.aborted) return;
      this.stop();
      if (!this.hidden) return;
      const delay = Math.min(60000, 2000 * 2 ** Math.min(5, this.failures++));
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.ensure(reason === 'auth');
      }, delay);
    };
    void this.options(renew)
      .then((options) => {
        if (signal.aborted) return;
        return this.connect(this.source, {
          ...options,
          signal,
          onReady: () => {
            if (!signal.aborted && this.hidden) {
              clearTimeout(deadline);
              this.owner = true;
              this.failures = 0;
            }
          },
          onEvent: (event) => {
            if (!signal.aborted && this.owner) this.admit(event);
          },
          onError: fail,
        });
      })
      .catch(() => fail('network'));
  }
  stop() {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.owner = false;
    this.task?.abort();
    this.task = undefined;
  }
}
