import { FairnessCancelledError, FairnessStateBusyError } from './errors';
import type { FairnessProjection } from './model';
import { parseFairnessEntries, participantNameKey, sameStrings } from './roster';

const RETRY_MS = [40, 120, 360, 1080];

/** An input edit belongs to this tab and profile. A peer may briefly own
 * the origin lock without ever publishing a notification. Only the latest
 * edit may retry and a replay must never become a pending roster edit. */
export class LocalRosterInputs {
  private snapshot: readonly string[] = [];
  private dirty = false;
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  get values(): readonly string[] {
    return this.snapshot;
  }

  update(inputs: readonly string[], restore: boolean): boolean {
    if (sameStrings(this.snapshot, inputs)) {
      if (restore) this.synced(inputs);
      return false;
    }
    this.cancel();
    this.snapshot = [...inputs];
    this.dirty = !restore;
    return true;
  }

  cancel() {
    this.revision++;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  changedProfile() {
    this.cancel();
    this.dirty = true;
  }

  synced(inputs: readonly string[]) {
    if (!sameStrings(this.snapshot, inputs)) return;
    this.cancel();
    this.dirty = false;
  }

  syncEdit(sync: (inputs: readonly string[]) => Promise<unknown>, onError: (error: unknown) => void) {
    this.cancel();
    const version = this.revision;
    const snapshot = this.snapshot;
    const run = (attempt: number) => {
      if (this.revision !== version) return;
      this.timer = null;
      void sync(snapshot).then(
        () => {
          if (this.revision === version) this.dirty = false;
        },
        (error: unknown) => {
          if (this.revision !== version) return;
          if (error instanceof FairnessStateBusyError && attempt < RETRY_MS.length) {
            this.timer = setTimeout(() => run(attempt + 1), RETRY_MS[attempt]);
          } else if (!(error instanceof FairnessCancelledError)) onError(error);
        }
      );
    };
    run(0);
  }

  mayPrecompute(projection: FairnessProjection, aliases: ReadonlyMap<string, string>, parseGroups: boolean): boolean {
    if (this.dirty) return true;
    try {
      const rows = parseFairnessEntries(this.snapshot, parseGroups);
      if (rows.length !== this.snapshot.length) return false;
      const known = new Set<string>();
      for (const participant of projection.participants) {
        known.add(participantNameKey(participant.displayName));
        const pinned = aliases.get(participant.id);
        if (pinned) known.add(participantNameKey(pinned));
      }
      return rows.every((row) => row.memberNames.every((name) => known.has(participantNameKey(name))));
    } catch {
      return false;
    }
  }
}
