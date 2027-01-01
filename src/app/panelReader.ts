/** One read per visible panel, with a trailing read if data changed mid-flight.
 * In particular, Fair updates can arrive from a local action, the coordinator
 * and another tab before the first IndexedDB snapshot has finished. */
export class PanelReader<T> {
  private visible = false;
  private revision = 0;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly read: () => Promise<T>,
    private readonly publish: (value: T) => void,
    private readonly report: (error: unknown) => void
  ) {}

  open() {
    this.visible = true;
    return this.refresh();
  }

  close() {
    this.visible = false;
    this.revision++;
  }

  refresh = (): Promise<void> => {
    if (!this.visible) return Promise.resolve();
    this.revision++;
    return (this.pending ??= this.drain());
  };

  private async drain() {
    await Promise.resolve();
    try {
      while (this.visible) {
        const revision = this.revision;
        try {
          const value = await this.read();
          if (revision === this.revision) this.publish(value);
        } catch (error) {
          if (revision === this.revision) this.report(error);
        }
        if (revision === this.revision) return;
      }
    } finally {
      this.pending = null;
    }
  }
}
