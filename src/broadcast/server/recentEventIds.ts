const CAPACITY = 2048;

/**
 * Per-connection FIFO. Repeated frames do not extend an ID's lifetime.
 * The circular array shares the Set's strings and avoids scanning a growing
 * run of deleted Set entries on every eviction during a busy stream.
 * Durable room receipts independently cover reconnects and batch retries.
 */
export class RecentEventIds {
  private readonly ids = new Set<string>();
  private readonly order: string[] = [];
  private next = 0;

  accept(id: string): boolean {
    if (this.ids.has(id)) return false;
    if (this.order.length === CAPACITY) this.ids.delete(this.order[this.next]);
    this.ids.add(id);
    this.order[this.next] = id;
    this.next = (this.next + 1) % CAPACITY;
    return true;
  }

  clear(): void {
    this.ids.clear();
    this.order.length = 0;
    this.next = 0;
  }
}
