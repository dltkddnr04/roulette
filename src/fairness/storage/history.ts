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

type StoredHistoryMetadata = {
  sequence: typeof HISTORY_METADATA_SEQUENCE;
  kind: 'history-metadata';
  /** Legacy v2 global revision, retained for the default profile migration. */
  revision?: number;
  revisions?: Record<string, number>;
  /** Per-profile summaries. Older writers omit this field when updating metadata. */
  summaries?: Record<string, FairnessHistorySummary>;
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

export function scanHistory<T>(
  scope: TransactionScope<T>,
  store: IDBObjectStore,
  profileId: string,
  onEvent: (row: StoredFairnessEvent) => void,
  complete: (metadata?: StoredHistoryMetadata) => void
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
      if (paged && records.length === HISTORY_PAGE_SIZE) {
        read(IDBKeyRange.lowerBound(records[records.length - 1].sequence, true));
      } else {
        complete(metadata);
      }
    });
  };
  read();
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
    if (validHistorySummary(summary)) {
      callback(metadata, summary, false);
      return;
    }
    // Legacy databases and older tabs have no summary. Rebuild in this same
    // transaction so a concurrent writer cannot race the scan.
    let eventCount = 0;
    let tailEventId: string | null = null;
    scanHistory(
      scope,
      store,
      profileId,
      (record) => {
        eventCount++;
        tailEventId = record?.event?.eventId ?? null;
      },
      () => {
        const rebuilt = { eventCount, tailEventId };
        callback({ ...metadata, summaries: { ...metadata.summaries, [profileId]: rebuilt } }, rebuilt, true);
      }
    );
  });
}

type HistoryChange =
  | Readonly<{ type: 'append'; events: readonly FairnessEvent[] }>
  | Readonly<{ type: 'replace'; events: readonly FairnessEvent[] }>;

export function withNextHistoryRevision<T>(
  scope: TransactionScope<T>,
  store: IDBObjectStore,
  profileId: string,
  change: HistoryChange,
  callback: (revision: number, metadata: StoredHistoryMetadata) => void
): void {
  withHistoryMetadata(scope, store, profileId, (metadata, previous) => {
    const revision = historyRevision(metadata, profileId) + 1;
    const revisions = {
      ...metadata.revisions,
      [DEFAULT_FAIRNESS_PROFILE_ID]: historyRevision(metadata, DEFAULT_FAIRNESS_PROFILE_ID),
      [profileId]: revision,
    };
    const summary: FairnessHistorySummary = {
      eventCount: (change.type === 'append' ? previous.eventCount : 0) + change.events.length,
      tailEventId:
        change.events[change.events.length - 1]?.eventId ?? (change.type === 'append' ? previous.tailEventId : null),
    };
    callback(revision, {
      sequence: HISTORY_METADATA_SEQUENCE,
      kind: 'history-metadata',
      revision: ownValue(revisions, DEFAULT_FAIRNESS_PROFILE_ID) ?? 0,
      revisions,
      summaries: { ...metadata.summaries, [profileId]: summary },
    });
  });
}
