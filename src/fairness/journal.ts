import type { FairnessDrawPreparedEvent, FairnessEvent, FairnessProjectedDraw, FairnessProjection } from './model';
import { IndexedFairnessProjection } from './projection';
import { matchesPreparation } from './settlement';
import { shareRoster } from './snapshots';
import type { FairnessEventStore, FairnessHistoryStamp } from './storage/types';

export type HistorySnapshot = { events: FairnessEvent[]; historyStamp: FairnessHistoryStamp | null };

function sameStamp(left: FairnessHistoryStamp | null, right: FairnessHistoryStamp | null): boolean {
  if (!left || !right) return left === right;
  return (
    left.revision === right.revision && left.eventCount === right.eventCount && left.tailEventId === right.tailEventId
  );
}

/**
 * Built-in IndexedDB stores can read the metadata row and the events in one
 * transaction. Older stores need a revision fence around their load.
 */
export async function loadHistorySnapshot(store: FairnessEventStore, profile: string): Promise<HistorySnapshot> {
  if (store.loadHistorySnapshot) return store.loadHistorySnapshot(profile);
  if (!store.loadHistoryStamp) return { events: await store.load(profile), historyStamp: null };
  let before = await store.loadHistoryStamp(profile);
  for (let attempt = 0; attempt < 8; attempt++) {
    const events = await store.load(profile);
    const after = await store.loadHistoryStamp(profile);
    if (sameStamp(before, after)) return { events, historyStamp: after };
    before = after;
  }
  throw new Error('Fairness history changed while loading');
}

/** All indexes describe the same owned, append-only log. The sole provisional
 * entry is the local drawPrepared installed between claim and finalization. */
export class FairnessJournal {
  private log: FairnessEvent[] = [];
  private stamp: FairnessHistoryStamp | null = null;
  private readonly eventIds = new Set<string>();
  // Only live, local callbacks need this fence. Do not retain another copy
  // of the roster. A refresh can replace a prepared draw under the same ID.
  private readonly pending = new Map<string, number | 'unconstrained' | 'replaced'>();
  private readonly aliases = new Map<string, string>();
  private view = new IndexedFairnessProjection([], { reusePreparedSnapshotArrays: true });
  private revision = 0;
  private identities = 0;

  get events(): readonly FairnessEvent[] {
    return this.log;
  }
  get projection(): FairnessProjection {
    return this.view.value;
  }
  get manualRenames(): ReadonlyMap<string, string> {
    return this.aliases;
  }
  get version(): number {
    return this.revision;
  }
  // A score change never alters the binding from raw names to participant
  // IDs. Eligibility and balances are always evaluated on the live projection.
  get identityVersion(): number {
    return this.identities;
  }
  hasEpoch(id: string): boolean {
    return this.view.hasEpoch(id);
  }
  participant(id: string) {
    return this.view.participant(id);
  }

  draw(drawId: string): FairnessProjectedDraw | undefined {
    return this.view.draw(drawId);
  }
  prepared(drawId: string): FairnessProjectedDraw | undefined {
    const draw = this.draw(drawId);
    return draw?.status === 'prepared' ? draw : undefined;
  }
  hasTerminal(drawId: string): boolean {
    const draw = this.draw(drawId);
    return draw !== undefined && draw.status !== 'prepared';
  }

  bindWinner(drawId: string, marbleId: number | undefined): void {
    this.pending.set(drawId, marbleId ?? 'unconstrained');
  }

  get hasLocalPreparation(): boolean {
    for (const state of this.pending.values()) if (state !== 'replaced') return true;
    return false;
  }

  ownsPreparation(drawId: string): boolean {
    const local = this.pending.get(drawId);
    return local !== undefined && local !== 'replaced';
  }

  verifiedMarble(drawId: string): number | undefined {
    const local = this.pending.get(drawId);
    return typeof local === 'number' ? local : undefined;
  }

  canSettle(drawId: string, expected: FairnessProjectedDraw | undefined): boolean {
    return this.pending.get(drawId) !== 'replaced' && matchesPreparation(expected, this.prepared(drawId));
  }

  private index(event: FairnessEvent) {
    if ('drawId' in event && event.type !== 'drawPrepared') this.pending.delete(event.drawId);
    this.eventIds.add(event.eventId);
    if (event.type === 'participantDiscovered' || event.type === 'participantRenamed') this.identities++;
    if (event.type === 'participantRenamed' && event.rawInput !== undefined)
      this.aliases.set(event.participantId, event.rawInput);
  }

  install(snapshot: HistorySnapshot): void {
    // The store returns detached, validated events. Read models make their own
    // copies on demand. Do not keep a second deep copy of every large roster.
    let previous: FairnessDrawPreparedEvent | undefined;
    const events = snapshot.events.map((event) => {
      if (event.type !== 'drawPrepared') return event;
      previous = shareRoster(previous, event);
      return previous;
    });
    const view = new IndexedFairnessProjection(events, { reusePreparedSnapshotArrays: true });
    this.log = events;
    for (const id of this.pending.keys()) {
      const current = view.draw(id);
      if (current?.status !== 'prepared') this.pending.delete(id);
      else if (!matchesPreparation(this.prepared(id), current)) this.pending.set(id, 'replaced');
    }
    this.view = view;
    this.stamp = snapshot.historyStamp;
    this.eventIds.clear();
    this.aliases.clear();
    this.identities++;
    for (const event of this.log) this.index(event);
    this.revision++;
  }

  reset(afterClear = false): void {
    const historyStamp =
      afterClear && this.stamp ? { revision: this.stamp.revision + 1, eventCount: 0, tailEventId: null } : null;
    this.install({ events: [], historyStamp });
  }

  async changes(store: FairnessEventStore, profile: string): Promise<HistorySnapshot | null> {
    const version = this.revision;
    if (this.stamp && store.loadHistoryStamp) {
      const latest = await store.loadHistoryStamp(profile);
      if (version !== this.revision || sameStamp(this.stamp, latest)) return null;
    }
    const snapshot = await loadHistorySnapshot(store, profile);
    if (version !== this.revision || (snapshot.historyStamp && sameStamp(this.stamp, snapshot.historyStamp)))
      return null;
    // Replacements can reuse event IDs. Only compare bodies for equal-size
    // histories, and avoid retaining a serialized copy of the complete log.
    if (
      this.log.length === snapshot.events.length &&
      this.log.every((event, index) => JSON.stringify(event) === JSON.stringify(snapshot.events[index]))
    ) {
      this.stamp = snapshot.historyStamp;
      return null;
    }
    return snapshot;
  }

  /** Provisional entries are already counted when their terminal transaction commits. */
  claim(event: FairnessDrawPreparedEvent): void {
    this.assertNewEvents([event]);
    this.apply([event], 0);
  }

  /**
   * A rejected settlement is ambiguous. A legacy store can commit a prefix
   * and an adapter can reject after committing both records. Remove only the
   * exact local preview and force a durable read before the next recovery,
   * even if the transaction aborted without changing the history stamp.
   */
  abandonClaim(event: FairnessDrawPreparedEvent): void {
    if (!this.prepared(event.drawId) || !this.log.includes(event)) return;
    this.install({ events: this.log.filter((entry) => entry !== event), historyStamp: null });
  }

  persisted(events: readonly FairnessEvent[], revisionIncrement = 1): boolean {
    const newEvents = events.filter((event) => !this.eventIds.has(event.eventId));
    if (!newEvents.length) return false;
    this.apply(newEvents, revisionIncrement);
    return true;
  }

  private apply(events: readonly FairnessEvent[], increment: number): void {
    this.view.apply(events);
    for (const event of events) {
      this.log.push(event);
      this.index(event);
    }
    if (increment && this.stamp) {
      this.stamp = {
        revision: this.stamp.revision + increment,
        eventCount: this.log.length,
        tailEventId: this.log[this.log.length - 1]?.eventId ?? null,
      };
    }
    this.revision++;
  }

  // Event rows use an auto-increment key. A duplicate domain ID would be
  // accepted by IndexedDB but rejected by the next reload. Check only the
  // new IDs against the live indexes, including provisional preparations.
  assertNewEvents(events: readonly FairnessEvent[]): void {
    const pending = events.length > 1 ? new Set<string>() : null;
    let epochs: Set<string> | undefined;
    let draws: Set<string> | undefined;
    for (const event of events) {
      if (this.eventIds.has(event.eventId) || pending?.has(event.eventId))
        throw new Error('Fairness event ID already exists');
      pending?.add(event.eventId);
      if (event.type === 'drawPrepared') {
        if (this.draw(event.drawId) || draws?.has(event.drawId)) throw new Error('Fairness draw ID already exists');
        if (pending) (draws ??= new Set()).add(event.drawId);
      } else if (event.type === 'epochStarted') {
        if (this.hasEpoch(event.epochId) || epochs?.has(event.epochId))
          throw new Error('Fairness epoch ID already exists');
        if (pending) (epochs ??= new Set()).add(event.epochId);
      }
    }
  }

  async append(store: FairnessEventStore, profile: string, events: readonly FairnessEvent[]): Promise<void> {
    if (!events.length) return;
    this.assertNewEvents(events);
    if (events.length > 1 && store.appendMany) {
      await store.appendMany(events, profile);
      this.apply(events, 1);
      return;
    }
    // Custom stores implementing the original single-event API can commit
    // a prefix. Mirror each committed event before attempting the next.
    for (const event of events) {
      await store.append(event, profile);
      this.apply([event], 1);
    }
  }
}
