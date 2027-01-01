import { writeLocalStorage } from '../utils/storage';
import type { FairnessStateChange } from './contracts';

const CHANNEL = 'marble-roulette-fairness-state-v1';
const STORAGE_KEY = 'mbr_fairness_state_change';

/** A rejection belongs to its caller. Subsequent operations still run. */
export class SerialOperations {
  private tail: Promise<void> = Promise.resolve();

  get idle(): Promise<void> {
    return this.tail;
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}

/** A notification is a hint. Only the durable store supplies draw state. */
export class FairnessNotifications {
  private readonly listeners = new Set<(change: FairnessStateChange) => void>();
  private channel: BroadcastChannel | null = null;
  private refreshing: Promise<void> | null = null;
  private pending = false;
  private closed = false;
  private sequence = 0;

  constructor(
    private readonly refresh: () => Promise<void>,
    private readonly onError: (error: unknown) => void,
    private readonly storageNonce: () => string
  ) {
    if (typeof window === 'undefined') return;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(CHANNEL);
        this.channel.addEventListener('message', this.receive);
        return;
      } catch {
        this.channel?.close();
        this.channel = null;
      }
    }
    window.addEventListener('storage', this.storageChanged);
  }

  private readonly storageChanged = (event: StorageEvent): void => {
    if (event.key === STORAGE_KEY || event.key === null) this.receive();
  };

  private readonly receive = (): void => {
    if (this.closed) return;
    if (this.refreshing) {
      this.pending = true;
      return;
    }
    this.refreshing = this.refresh()
      .catch(this.onError)
      .finally(() => {
        this.refreshing = null;
        if (this.pending) {
          this.pending = false;
          this.receive();
        }
      });
  };

  get revision(): number {
    return this.sequence;
  }

  subscribe(listener: (change: FairnessStateChange) => void): () => void {
    if (!this.closed) this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(change: FairnessStateChange): void {
    this.sequence++;
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (error) {
        // Observers run after persistence. Never roll back a successful write
        // or skip downstream subscriptions when a UI observer fails.
        console.error('Fairness state listener failed', error);
      }
    }
    if (!change.external) this.publish();
  }

  /** Announce a private reservation transition without refreshing the local UI. */
  publish(): void {
    if (this.channel) {
      try {
        this.channel.postMessage({ type: 'fairness-state-changed' });
        return;
      } catch {
        // Fallback for a channel that closed while a write was pending.
      }
    }
    if (this.closed) return;
    try {
      writeLocalStorage(STORAGE_KEY, this.storageNonce());
    } catch {
      // A failed nonce source cannot roll back the committed write either.
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    this.pending = false;
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.storageChanged);
    if (this.channel) {
      this.channel.removeEventListener('message', this.receive);
      this.channel.close();
      this.channel = null;
    }
    await this.refreshing;
  }
}
