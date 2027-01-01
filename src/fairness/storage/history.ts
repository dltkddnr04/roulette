import type { FairnessEvent } from '../../fairness';
import { DEFAULT_FAIRNESS_PROFILE_ID } from './constants';
import { profileMatches } from './records';
import type { TransactionScope } from './transaction';
import type { FairnessHistoryStamp } from './types';

export type StoredFairnessEvent = {
  sequence?: number;
  profileId?: string;
  event: FairnessEvent;
};

// Keep the per-profile history revision in the existing event store instead
// of adding another metadata store. The reserved negative key is never
// produced by the event store's auto-increment key generator and is filtered
// from the public log.
export const HISTORY_METADATA_SEQUENCE = -1;

type HistoryBounds = { first: number; last: number };

type StoredHistoryMetadata = {
  sequence: typeof HISTORY_METADATA_SEQUENCE;
  kind: 'history-metadata';
  /** Legacy v2 global revision, retained for the default profile migration. */
  revision?: number;
  revisions?: Record<string, number>;
  /** Per-profile summaries. Older writers omit this field when updating metadata. */
  summaries?: Record<string, FairnessHistorySummary>;
  // Optional physical key hints. Older tabs can drop them without changing
  // the public history stamp or the database version.
  bounds?: Record<string, HistoryBounds>;
};

type FairnessHistorySummary = Pick<FairnessHistoryStamp, 'eventCount' | 'tailEventId'>;

export function isHistoryMetadata(value: unknown): value is StoredHistoryMetadata {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { sequence?: unknown }).sequence === HISTORY_METADATA_SEQUENCE &&
    (value as { kind?: unknown }).kind === 'history-metadata'
  );
}

function readHistoryRevision(value: unknown): number {
  if (
    value &&
    typeof value === 'object' &&
    Number.isSafeInteger((value as { revision?: unknown }).revision) &&
    (value as { revision: number }).revision >= 0
  ) {
    return (value as { revision: number }).revision;
  }
  return 0;
}

export function ownValue<T>(values: Record<string, T> | undefined, key: string): T | undefined {
  return values && Object.getOwnPropertyDescriptor(values, key) ? values[key] : undefined;
}

export function historyRevision(metadata: StoredHistoryMetadata | undefined, profileId: string): number {
  const revision = ownValue(metadata?.revisions, profileId);
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
    ? revision
    : profileId === DEFAULT_FAIRNESS_PROFILE_ID
      ? readHistoryRevision(metadata)
      : 0;
}

export function validHistorySummary(value: unknown): value is FairnessHistorySummary {
  if (!value || typeof value !== 'object') return false;
  const { eventCount, tailEventId } = value as Partial<FairnessHistorySummary>;
  return (
    typeof eventCount === 'number' &&
    Number.isSafeInteger(eventCount) &&
    eventCount >= 0 &&
    (eventCount === 0 ? tailEventId === null : typeof tailEventId === 'string')
  );
}

// Keep the v3 schema readable by installed clients. Each page, including
// metadata, belongs to the same transaction. The primary key is monotone
// but may have gaps left by another profile or an older replacement.
const HISTORY_PAGE_SIZE = 128;

function profileBounds(metadata: StoredHistoryMetadata | undefined, profileId: string): HistoryBounds | undefined {
  const bounds = ownValue(metadata?.bounds, profileId);
  if (!bounds || !Number.isSafeInteger(bounds.first) || !Number.isSafeInteger(bounds.last)) return;
  return bounds.first > 0 && bounds.last >= bounds.first ? bounds : undefined;
}

export function scanHistory<T>(
  scope: TransactionScope<T>,
  store: IDBObjectStore,
  profileId: string,
  onEvent: (row: StoredFairnessEvent) => void,
  complete: (metadata?: StoredHistoryMetadata) => void,
  bounds?: HistoryBounds
): void {
  let metadata: StoredHistoryMetadata | undefined;
  const paged = typeof IDBKeyRange !== 'undefined' && store.keyPath === 'sequence';
  const read = (range?: IDBKeyRange): void => {
    const request = paged ? store.getAll(range, HISTORY_PAGE_SIZE) : store.getAll();
    scope.onSuccess(request, (records) => {
      for (const row of records) {
        if (isHistoryMetadata(row)) metadata = row;
        else if (profileMatches(row, profileId)) onEvent(row);
      }
      const lastKey = records[records.length - 1]?.sequence;
      if (paged && records.length === HISTORY_PAGE_SIZE && (!bounds || lastKey < bounds.last)) {
        read(bounds ? IDBKeyRange.bound(lastKey, bounds.last, true) : IDBKeyRange.lowerBound(lastKey, true));
      } else {
        complete(metadata);
      }
    });
  };
  read(paged && bounds ? IDBKeyRange.bound(bounds.first, bounds.last) : undefined);
}

/** Read or reconstruct a summary while holding the event store transaction. */
export function withHistoryMetadata<T>(
  scope: TransactionScope<T>,
  store: IDBObjectStore,
  profileId: string,
  callback: (metadata: StoredHistoryMetadata, summary: FairnessHistorySummary, migrated: boolean) => void
): void {
  const request = store.get(HISTORY_METADATA_SEQUENCE);
  scope.onSuccess(request, (result) => {
    const existing = isHistoryMetadata(result) ? result : undefined;
    const metadata: StoredHistoryMetadata = existing ?? {
      sequence: HISTORY_METADATA_SEQUENCE,
      kind: 'history-metadata',
    };
    const summary = ownValue(metadata.summaries, profileId);
    if (validHistorySummary(summary) && (!summary.eventCount || profileBounds(metadata, profileId))) {
      callback(metadata, summary, false);
      return;
    }
    // Legacy databases and older tabs have no summary. Rebuild in this same
    // transaction so a concurrent writer cannot race the scan.
    let eventCount = 0;
    let bounds: HistoryBounds | undefined;
    let tailEventId: string | null = null;
    scanHistory(
      scope,
      store,
      profileId,
      (record) => {
        eventCount++;
        if (record?.sequence !== undefined) {
          if (bounds) bounds.last = record.sequence;
          else bounds = { first: record.sequence, last: record.sequence };
        }
        tailEventId = record?.event?.eventId ?? null;
      },
      () => {
        const rebuilt = { eventCount, tailEventId };
        if (bounds) metadata.bounds = { ...metadata.bounds, [profileId]: bounds };
        callback({ ...metadata, summaries: { ...metadata.summaries, [profileId]: rebuilt } }, rebuilt, true);
      }
    );
  });
}

// Snapshot rows must use exactly the metadata revision read in the same
// transaction. A missing, stale or incomplete range never truncates the log.
export function readHistoryRows(
  scope: TransactionScope<number>,
  store: IDBObjectStore,
  profileId: string,
  events: FairnessEvent[],
  decode: (value: unknown) => FairnessEvent
): void {
  const append = (row: StoredFairnessEvent) => {
    if (!row?.event) throw new Error('Fairness storage is corrupt');
    events.push(decode(row.event));
  };
  const fullScan = () => {
    events.length = 0;
    scanHistory(scope, store, profileId, append, (metadata) => scope.result(historyRevision(metadata, profileId)));
  };
  if (typeof IDBKeyRange === 'undefined') {
    fullScan();
    return;
  }
  scope.onSuccess(store.get(HISTORY_METADATA_SEQUENCE), (value) => {
    const metadata = isHistoryMetadata(value) ? value : undefined;
    const summary = ownValue(metadata?.summaries, profileId);
    const bounds = profileBounds(metadata, profileId);
    if (!bounds || !validHistorySummary(summary)) return fullScan();
    scanHistory(
      scope,
      store,
      profileId,
      append,
      () => {
        if (events.length !== summary.eventCount || events[events.length - 1]?.eventId !== summary.tailEventId) {
          fullScan();
          return;
        }
        scope.result(historyRevision(metadata, profileId));
      },
      bounds
    );
  });
}

const EMPTY_SUMMARY = { eventCount: 0, tailEventId: null };

export function appendHistory<T>(
  scope: TransactionScope<T>,
  store: IDBObjectStore,
  profileId: string,
  events: readonly FairnessEvent[]
): void {
  withHistoryMetadata(scope, store, profileId, (metadata, previous) => {
    writeHistory(scope, store, profileId, events, metadata, previous);
  });
}

/** Replace and append have the same commit point. Derive both hints from
 * generated keys in the write transaction, never by predicting a sequence. */
export function writeHistory<T>(
  scope: TransactionScope<T>,
  store: IDBObjectStore,
  profileId: string,
  events: readonly FairnessEvent[],
  metadata?: StoredHistoryMetadata,
  previous: FairnessHistorySummary = EMPTY_SUMMARY
): void {
  const revision = historyRevision(metadata, profileId) + 1;
  const revisions = {
    ...metadata?.revisions,
    [DEFAULT_FAIRNESS_PROFILE_ID]: historyRevision(metadata, DEFAULT_FAIRNESS_PROFILE_ID),
    [profileId]: revision,
  };
  const summary = {
    eventCount: previous.eventCount + events.length,
    tailEventId: events[events.length - 1]?.eventId ?? previous.tailEventId,
  };
  const bounds: Record<string, HistoryBounds> = Object.assign(Object.create(null), metadata?.bounds);
  const first = previous.eventCount ? profileBounds(metadata, profileId)?.first : undefined;
  delete bounds[profileId];
  const commit = () => {
    store.put({
      sequence: HISTORY_METADATA_SEQUENCE,
      kind: 'history-metadata',
      revision: ownValue(revisions, DEFAULT_FAIRNESS_PROFILE_ID) ?? 0,
      revisions,
      summaries: { ...metadata?.summaries, [profileId]: summary },
      bounds,
    } satisfies StoredHistoryMetadata);
  };
  if (!events.length) {
    commit();
    return;
  }
  const add = (event: FairnessEvent) => store.add({ event, profileId } satisfies StoredFairnessEvent);
  const start = add(events[0]);
  let end = start;
  for (let i = 1; i < events.length; i++) end = add(events[i]);
  scope.onSuccess(end, (last) => {
    const lower = previous.eventCount ? first : start.result;
    if (typeof lower === 'number' && typeof last === 'number') bounds[profileId] = { first: lower, last };
    commit();
  });
}
