import {
  FAIRNESS_DATA_VERSION,
  type FairnessDrawCancelledEvent,
  type FairnessDrawPreparedEvent,
  type FairnessEvent,
  type FairnessProfile,
  validateFairnessEvent,
  validateFairnessExport,
} from './fairness';
import {
  DATABASE_NAME,
  DATABASE_VERSION,
  EVENT_STORE_NAME,
  PROFILE_STORE_NAME,
  RESERVATION_STORE_NAME,
} from './fairness/storage/constants';
import {
  HISTORY_METADATA_SEQUENCE,
  historyRevision,
  isHistoryMetadata,
  ownValue,
  type StoredFairnessEvent,
  validHistorySummary,
  withHistoryMetadata as withNextHistoryRead,
  withNextHistoryRevision,
} from './fairness/storage/history';
import {
  clone,
  isReservationRetry,
  profileIdOrDefault,
  profileMatches,
  profileOrder,
  readProfiles,
  storageUnavailable,
  validateProfile,
  validateReservation,
} from './fairness/storage/records';
import type { TransactionScope } from './fairness/storage/transaction';
import { runTransaction } from './fairness/storage/transaction';
import {
  claim,
  discardInvalid,
  discardReady,
  finalization,
  recovery,
  removeMatching,
} from './fairness/storage/transitions';

export type {
  FairnessEventStore,
  FairnessHistoryStamp,
  FairnessInvalidReservationDiscardResult,
  FairnessReservationClaimResult,
  FairnessReservationDiscardResult,
  FairnessReservationIdentity,
  FairnessReservationRecord,
  FairnessReservationTerminalEvent,
} from './fairness/storage/types';

import { DEFAULT_FAIRNESS_PROFILE_ID, DEFAULT_FAIRNESS_PROFILE_NAME } from './fairness/storage/constants';
import type {
  FairnessEventStore,
  FairnessHistoryStamp,
  FairnessInvalidReservationDiscardResult,
  FairnessReservationClaimResult,
  FairnessReservationDiscardResult,
  FairnessReservationIdentity,
  FairnessReservationRecord,
  FairnessReservationTerminalEvent,
} from './fairness/storage/types';

export { DEFAULT_FAIRNESS_PROFILE_ID, DEFAULT_FAIRNESS_PROFILE_NAME } from './fairness/storage/constants';

export class IndexedDbFairnessStore implements FairnessEventStore {
  private databasePromise: Promise<IDBDatabase> | null = null;
  private quarantine = { unknown: false, profiles: new Set<string>() };
  private quarantineRead = 0;
  private quarantinePublished = 0;

  close(): void {
    const pending = this.databasePromise;
    this.databasePromise = null;
    void pending?.then(
      (database) => database.close(),
      () => undefined
    );
  }

  private open(): Promise<IDBDatabase> {
    if (this.databasePromise) return this.databasePromise;

    const databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(storageUnavailable());
        return;
      }

      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(EVENT_STORE_NAME)) {
          request.result.createObjectStore(EVENT_STORE_NAME, { keyPath: 'sequence', autoIncrement: true });
        }
        if (!request.result.objectStoreNames.contains(RESERVATION_STORE_NAME)) {
          request.result.createObjectStore(RESERVATION_STORE_NAME, { keyPath: 'reservationId' });
        }
        if (!request.result.objectStoreNames.contains(PROFILE_STORE_NAME)) {
          request.result.createObjectStore(PROFILE_STORE_NAME, { keyPath: 'id' });
        }
      };
      let blocked = false;
      request.onsuccess = () => {
        const database = request.result;
        // onblocked does not cancel the browser request. A successful late
        // open no longer has an owner and would block future upgrades.
        if (blocked) {
          database.close();
          return;
        }
        database.onversionchange = () => {
          database.close();
          if (this.databasePromise === databasePromise) this.databasePromise = null;
        };
        resolve(database);
      };
      request.onerror = () => reject(request.error ?? storageUnavailable());
      request.onblocked = () => {
        blocked = true;
        reject(new Error('Fairness storage is blocked'));
      };
    }).catch((error) => {
      if (this.databasePromise === databasePromise) this.databasePromise = null;
      throw error;
    });

    this.databasePromise = databasePromise;
    return databasePromise;
  }

  private async request<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
    storeName = EVENT_STORE_NAME
  ): Promise<T> {
    const database = await this.open();
    return runTransaction<T>(database, storeName, mode, (scope) => {
      scope.onSuccess(operation(scope.store(storeName)), (result) => scope.result(result));
    });
  }

  private async reservationTransaction<T>(
    reservationId: string,
    stores: string | string[],
    operation: (raw: unknown, scope: TransactionScope<T>, store: IDBObjectStore) => void
  ): Promise<T> {
    const database = await this.open();
    return runTransaction<T>(database, stores, 'readwrite', (scope) => {
      const store = scope.store(RESERVATION_STORE_NAME);
      scope.onSuccess(store.get(reservationId), (raw) => operation(raw, scope, store));
    });
  }

  private async transitionReservation<T>(
    reservationId: string,
    decide: (raw: unknown) => { result: T; put?: FairnessReservationRecord; remove?: true }
  ): Promise<T> {
    return this.reservationTransaction<T>(reservationId, RESERVATION_STORE_NAME, (raw, scope, store) => {
      const decision = decide(raw);
      if (decision.put) store.put(decision.put);
      if (decision.remove) store.delete(reservationId);
      scope.result(decision.result);
    });
  }

  async load(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<FairnessEvent[]> {
    return (await this.loadHistorySnapshot(profileId)).events;
  }

  async loadHistorySnapshot(profileId = DEFAULT_FAIRNESS_PROFILE_ID) {
    const scopedProfileId = profileIdOrDefault(profileId);
    const records = await this.request<unknown[]>('readonly', (store) => store.getAll());
    const scoped: FairnessEvent[] = [];
    let revision = 0;
    for (const record of records) {
      if (isHistoryMetadata(record)) {
        revision = historyRevision(record, scopedProfileId);
        continue;
      }
      if (!profileMatches(record, scopedProfileId)) continue;
      if (!record || typeof record !== 'object' || !('event' in record) || !record.event)
        throw new Error('Fairness storage is corrupt');
      scoped.push(record.event as FairnessEvent);
    }
    const events = [
      ...validateFairnessExport({ version: FAIRNESS_DATA_VERSION, mode: 'simple', events: scoped }).events,
    ];
    return {
      events,
      historyStamp: { revision, eventCount: events.length, tailEventId: events[events.length - 1]?.eventId ?? null },
    };
  }

  async loadHistoryStamp(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<FairnessHistoryStamp> {
    const scopedProfileId = profileIdOrDefault(profileId);
    const stored = await this.request<unknown>('readonly', (store) => store.get(HISTORY_METADATA_SEQUENCE));
    const metadata = isHistoryMetadata(stored) ? stored : undefined;
    const summary = ownValue(metadata?.summaries, scopedProfileId);
    if (validHistorySummary(summary)) {
      return { revision: historyRevision(metadata, scopedProfileId), ...summary };
    }

    // Re-read under a write lock before migrating. A writer may have updated
    // the metadata between the initial read and the migration transaction.
    const database = await this.open();
    return runTransaction<FairnessHistoryStamp>(database, EVENT_STORE_NAME, 'readwrite', (scope) => {
      const eventStore = scope.store(EVENT_STORE_NAME);
      // Re-read under the write lock before migrating a legacy summary.
      withNextHistoryRead(scope, eventStore, scopedProfileId, (current, summary, migrated) => {
        scope.result({ revision: historyRevision(current, scopedProfileId), ...summary });
        if (migrated) eventStore.put(current);
      });
    });
  }

  async loadReservations(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<FairnessReservationRecord[]> {
    const scopedProfileId = profileIdOrDefault(profileId);
    const read = ++this.quarantineRead;
    const records = await this.request<unknown[]>('readonly', (store) => store.getAll(), RESERVATION_STORE_NAME);
    const reservations: FairnessReservationRecord[] = [];
    const invalidReadyReservationIds: string[] = [];
    const quarantine = { unknown: false, profiles: new Set<string>() };
    for (const record of records) {
      const object = record && typeof record === 'object' ? (record as Record<string, unknown>) : undefined;
      const rawProfileId = object?.profileId;
      const attributable =
        rawProfileId === undefined ||
        (typeof rawProfileId === 'string' && rawProfileId.trim().length > 0 && rawProfileId.length <= 256);
      const recordProfile = profileIdOrDefault(typeof rawProfileId === 'string' ? rawProfileId : undefined);
      const inScope = attributable && recordProfile === scopedProfileId;
      // Inspect claimed records across profiles so concurrent scoped reads cannot
      // erase another profile's quarantine. Unattributable claims block all profiles.
      if (!inScope && object?.state !== 'claimed') continue;
      try {
        const reservation = validateReservation(record);
        if (inScope) reservations.push(reservation);
      } catch {
        if (object?.state === 'claimed') {
          if (attributable) quarantine.profiles.add(recordProfile);
          else quarantine.unknown = true;
        } else if (inScope && typeof object?.reservationId === 'string') {
          invalidReadyReservationIds.push(object.reservationId);
        }
      }
    }
    if (read >= this.quarantinePublished) {
      this.quarantinePublished = read;
      this.quarantine = quarantine;
    }
    // A single malformed speculative record must not make the Fairness control
    // plane unavailable. A malformed record that claims to be active is
    // quarantined rather than deleted: another live document may own it, and
    // the store cannot safely prove otherwise without a valid identity.
    await Promise.all(
      invalidReadyReservationIds.map((reservationId) =>
        this.discardInvalidReadyReservation(reservationId).catch(() => 'missing' as const)
      )
    );
    return reservations;
  }

  async loadProfiles(): Promise<FairnessProfile[]> {
    const records = await this.request<unknown[]>('readonly', (store) => store.getAll(), PROFILE_STORE_NAME);
    const profiles = readProfiles(records);
    if (profiles.some((profile) => profile.id === DEFAULT_FAIRNESS_PROFILE_ID)) return profiles;

    // A first visit can race another tab's bootstrap and rename. Recheck
    // inside a write transaction so an earlier empty read cannot undo it.
    const database = await this.open();
    return runTransaction<FairnessProfile[]>(database, PROFILE_STORE_NAME, 'readwrite', (scope) => {
      const store = scope.store(PROFILE_STORE_NAME);
      scope.onSuccess(store.getAll(), (records) => {
        const current = readProfiles(records);
        if (!current.some((profile) => profile.id === DEFAULT_FAIRNESS_PROFILE_ID)) {
          const now = Date.now();
          const profile = {
            id: DEFAULT_FAIRNESS_PROFILE_ID,
            name: DEFAULT_FAIRNESS_PROFILE_NAME,
            createdAt: now,
            updatedAt: now,
          };
          store.put(profile);
          current.push(profile);
          current.sort(profileOrder);
        }
        scope.result(current);
      });
    });
  }

  async saveProfile(profile: FairnessProfile): Promise<void> {
    const checked = validateProfile(profile);
    await this.request<IDBValidKey>('readwrite', (store) => store.put(checked), PROFILE_STORE_NAME);
  }

  async hasQuarantinedClaimedReservations(profileId?: string): Promise<boolean> {
    return (
      this.quarantine.unknown ||
      (profileId === undefined
        ? this.quarantine.profiles.size > 0
        : this.quarantine.profiles.has(profileIdOrDefault(profileId)))
    );
  }

  append(event: FairnessEvent, profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    return this.appendMany([event], profileId);
  }

  appendMany(events: readonly FairnessEvent[], profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    return this.writeEvents(events, profileId);
  }

  async createProfileWithEvents(profile: FairnessProfile, events: readonly FairnessEvent[]): Promise<void> {
    const checked = validateProfile(profile);
    await this.writeEvents(events, checked.id, checked);
  }

  private async writeEvents(
    events: readonly FairnessEvent[],
    profileId: string,
    newProfile?: FairnessProfile
  ): Promise<void> {
    if (events.length === 0 && !newProfile) return;
    const scopedProfileId = profileIdOrDefault(profileId);
    const checked = events.map((event) => validateFairnessEvent(event));
    const database = await this.open();
    await runTransaction<void>(
      database,
      newProfile ? [EVENT_STORE_NAME, PROFILE_STORE_NAME] : EVENT_STORE_NAME,
      'readwrite',
      (scope) => {
        if (newProfile) scope.store(PROFILE_STORE_NAME).add(newProfile);
        const eventStore = scope.store(EVENT_STORE_NAME);
        withNextHistoryRevision(
          scope,
          eventStore,
          scopedProfileId,
          { type: 'append', events: checked },
          (_revision, metadata) => {
            eventStore.put(metadata);
            for (const event of checked)
              eventStore.add({ event, profileId: scopedProfileId } satisfies StoredFairnessEvent);
          }
        );
      }
    );
  }

  async reserve(reservation: FairnessReservationRecord): Promise<void> {
    const checked = validateReservation(reservation);
    await this.reservationTransaction<void>(checked.reservationId, RESERVATION_STORE_NAME, (raw, _scope, store) => {
      if (!isReservationRetry(raw, checked)) store.add(checked);
    });
  }

  async removeReservation(reservationId: string, expected?: FairnessReservationIdentity): Promise<void> {
    if (!expected) {
      await this.request<undefined>('readwrite', (store) => store.delete(reservationId), RESERVATION_STORE_NAME);
      return;
    }
    await this.transitionReservation(reservationId, (raw) => removeMatching(raw, expected));
  }

  discardInvalidReadyReservation(reservationId: string): Promise<FairnessInvalidReservationDiscardResult> {
    return this.transitionReservation(reservationId, discardInvalid);
  }

  discardReadyReservation(
    reservationId: string,
    expected: FairnessReservationIdentity
  ): Promise<FairnessReservationDiscardResult> {
    return this.transitionReservation(reservationId, (raw) => discardReady(raw, expected));
  }

  claimReservation(
    reservationId: string,
    expected: FairnessReservationIdentity
  ): Promise<FairnessReservationClaimResult> {
    return this.transitionReservation(reservationId, (raw) => claim(raw, expected));
  }

  private commitReservation(
    reservationId: string,
    validate: (raw: unknown) => { reservation: FairnessReservationRecord; events: readonly FairnessEvent[] }
  ): Promise<void> {
    return this.reservationTransaction<void>(
      reservationId,
      [EVENT_STORE_NAME, RESERVATION_STORE_NAME],
      (raw, scope, store) => {
        const { reservation, events } = validate(raw);
        const eventStore = scope.store(EVENT_STORE_NAME);
        withNextHistoryRevision(
          scope,
          eventStore,
          reservation.profileId,
          { type: 'append', events },
          (_revision, metadata) => {
            for (const event of events)
              eventStore.add({ event, profileId: reservation.profileId } satisfies StoredFairnessEvent);
            store.delete(reservationId);
            eventStore.put(metadata);
          }
        );
      }
    );
  }

  async finalizeReservation(
    reservationId: string,
    preparedEvent: FairnessDrawPreparedEvent,
    terminalEvent: FairnessReservationTerminalEvent,
    expected?: FairnessReservationIdentity
  ): Promise<void> {
    return this.commitReservation(reservationId, finalization(preparedEvent, terminalEvent, expected));
  }

  async recoverClaimedReservation(
    reservationId: string,
    preparedEvent: FairnessDrawPreparedEvent | null,
    terminalEvent: FairnessDrawCancelledEvent,
    expected?: FairnessReservationIdentity
  ): Promise<void> {
    return this.commitReservation(reservationId, recovery(preparedEvent, terminalEvent, expected));
  }

  async replace(events: readonly FairnessEvent[], profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    const checked = events.map((event) => validateFairnessEvent(event));
    const scopedProfileId = profileIdOrDefault(profileId);
    const database = await this.open();
    await runTransaction<void>(database, [EVENT_STORE_NAME, RESERVATION_STORE_NAME], 'readwrite', (scope) => {
      const eventStore = scope.store(EVENT_STORE_NAME);
      const reservationStore = scope.store(RESERVATION_STORE_NAME);
      let eventRecords: StoredFairnessEvent[] | undefined;
      let reservationRecords: unknown[] | undefined;
      const commit = (): void => {
        if (!eventRecords || !reservationRecords) return;
        for (const record of eventRecords) {
          if (
            !isHistoryMetadata(record) &&
            record &&
            typeof record === 'object' &&
            profileMatches(record, scopedProfileId) &&
            record.sequence !== undefined
          )
            eventStore.delete(record.sequence);
        }
        for (const record of reservationRecords) {
          if (profileMatches(record, scopedProfileId) && record && typeof record === 'object') {
            const id = (record as { reservationId?: unknown }).reservationId;
            if (typeof id === 'string') reservationStore.delete(id);
          }
        }
        withNextHistoryRevision(
          scope,
          eventStore,
          scopedProfileId,
          { type: 'replace', events: checked },
          (_revision, metadata) => {
            eventStore.put(metadata);
            for (const event of checked)
              eventStore.add({ event, profileId: scopedProfileId } satisfies StoredFairnessEvent);
          }
        );
      };
      scope.onSuccess(eventStore.getAll(), (records) => {
        eventRecords = records;
        commit();
      });
      scope.onSuccess(reservationStore.getAll(), (records) => {
        reservationRecords = records;
        commit();
      });
    });
  }

  async clear(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    await this.replace([], profileId);
  }
}

/** Small deterministic store useful for pure orchestration tests and host integrations. */
export class InMemoryFairnessStore implements FairnessEventStore {
  private events = new Map<string, FairnessEvent[]>();
  private reservations = new Map<string, FairnessReservationRecord>();
  private historyRevision = new Map<string, number>();
  private profiles = new Map<string, FairnessProfile>();

  constructor(initialEvents: readonly FairnessEvent[] = []) {
    this.profiles.set(DEFAULT_FAIRNESS_PROFILE_ID, {
      id: DEFAULT_FAIRNESS_PROFILE_ID,
      name: DEFAULT_FAIRNESS_PROFILE_NAME,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    this.events.set(
      DEFAULT_FAIRNESS_PROFILE_ID,
      initialEvents.map((event) => validateFairnessEvent(event))
    );
    this.historyRevision.set(DEFAULT_FAIRNESS_PROFILE_ID, 0);
  }

  async load(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<FairnessEvent[]> {
    return clone(this.events.get(profileIdOrDefault(profileId)) ?? []);
  }

  async loadHistoryStamp(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<FairnessHistoryStamp> {
    const events = this.events.get(profileIdOrDefault(profileId)) ?? [];
    return {
      revision: this.historyRevision.get(profileIdOrDefault(profileId)) ?? 0,
      eventCount: events.length,
      tailEventId: events[events.length - 1]?.eventId ?? null,
    };
  }

  async loadProfiles(): Promise<FairnessProfile[]> {
    return clone([...this.profiles.values()].sort(profileOrder));
  }

  async saveProfile(profile: FairnessProfile): Promise<void> {
    this.profiles.set(profile.id, validateProfile(profile));
    if (!this.events.has(profile.id)) this.events.set(profile.id, []);
    if (!this.historyRevision.has(profile.id)) this.historyRevision.set(profile.id, 0);
  }

  async loadReservations(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<FairnessReservationRecord[]> {
    const scopedProfileId = profileIdOrDefault(profileId);
    return clone([...this.reservations.values()].filter((reservation) => reservation.profileId === scopedProfileId));
  }

  async hasQuarantinedClaimedReservations(_profileId?: string): Promise<boolean> {
    return false;
  }

  append(event: FairnessEvent, profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    return this.appendMany([event], profileId);
  }

  async createProfileWithEvents(profile: FairnessProfile, events: readonly FairnessEvent[]): Promise<void> {
    const checked = validateProfile(profile);
    if (this.profiles.has(checked.id)) throw new Error('Fairness profile already exists');
    const initialEvents = events.map((event) => validateFairnessEvent(event));
    this.profiles.set(checked.id, checked);
    this.events.set(checked.id, initialEvents);
    this.historyRevision.set(checked.id, 1);
  }

  async appendMany(changes: readonly FairnessEvent[], profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    if (changes.length === 0) return;
    const checked = changes.map((event) => validateFairnessEvent(event));
    const scopedProfileId = profileIdOrDefault(profileId);
    const events = this.events.get(scopedProfileId) ?? [];
    for (const event of checked) events.push(event);
    this.events.set(scopedProfileId, events);
    this.historyRevision.set(scopedProfileId, (this.historyRevision.get(scopedProfileId) ?? 0) + 1);
  }

  async reserve(reservation: FairnessReservationRecord): Promise<void> {
    const checked = validateReservation(reservation);
    if (!isReservationRetry(this.reservations.get(checked.reservationId), checked)) {
      this.reservations.set(checked.reservationId, checked);
    }
  }

  async removeReservation(reservationId: string, expected?: FairnessReservationIdentity): Promise<void> {
    this.transitionReservation(reservationId, (raw) => removeMatching(raw, expected));
  }

  private transitionReservation<T>(
    reservationId: string,
    decide: (raw: unknown) => { result: T; put?: FairnessReservationRecord; remove?: true }
  ): T {
    const decision = decide(this.reservations.get(reservationId));
    if (decision.put) this.reservations.set(reservationId, decision.put);
    if (decision.remove) this.reservations.delete(reservationId);
    return decision.result;
  }

  async discardInvalidReadyReservation(reservationId: string): Promise<FairnessInvalidReservationDiscardResult> {
    return this.transitionReservation(reservationId, discardInvalid);
  }

  async discardReadyReservation(
    reservationId: string,
    expected: FairnessReservationIdentity
  ): Promise<FairnessReservationDiscardResult> {
    return this.transitionReservation(reservationId, (raw) => discardReady(raw, expected));
  }

  async claimReservation(
    reservationId: string,
    expected: FairnessReservationIdentity
  ): Promise<FairnessReservationClaimResult> {
    return this.transitionReservation(reservationId, (raw) => claim(raw, expected));
  }

  private commitReservation(
    reservationId: string,
    validate: (raw: unknown) => { reservation: FairnessReservationRecord; events: readonly FairnessEvent[] }
  ): void {
    const { reservation, events: changes } = validate(this.reservations.get(reservationId));
    const events = this.events.get(reservation.profileId) ?? [];
    for (const event of changes) events.push(event);
    this.events.set(reservation.profileId, events);
    this.historyRevision.set(reservation.profileId, (this.historyRevision.get(reservation.profileId) ?? 0) + 1);
    this.reservations.delete(reservationId);
  }

  async finalizeReservation(
    reservationId: string,
    preparedEvent: FairnessDrawPreparedEvent,
    terminalEvent: FairnessReservationTerminalEvent,
    expected?: FairnessReservationIdentity
  ): Promise<void> {
    this.commitReservation(reservationId, finalization(preparedEvent, terminalEvent, expected));
  }

  async recoverClaimedReservation(
    reservationId: string,
    preparedEvent: FairnessDrawPreparedEvent | null,
    terminalEvent: FairnessDrawCancelledEvent,
    expected?: FairnessReservationIdentity
  ): Promise<void> {
    this.commitReservation(reservationId, recovery(preparedEvent, terminalEvent, expected));
  }

  async replace(events: readonly FairnessEvent[], profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    const scopedProfileId = profileIdOrDefault(profileId);
    this.events.set(
      scopedProfileId,
      events.map((event) => validateFairnessEvent(event))
    );
    this.historyRevision.set(scopedProfileId, (this.historyRevision.get(scopedProfileId) ?? 0) + 1);
    [...this.reservations.values()]
      .filter((reservation) => reservation.profileId === scopedProfileId)
      .forEach((reservation) => this.reservations.delete(reservation.reservationId));
  }

  async clear(profileId = DEFAULT_FAIRNESS_PROFILE_ID): Promise<void> {
    const scopedProfileId = profileIdOrDefault(profileId);
    this.events.set(scopedProfileId, []);
    this.historyRevision.set(scopedProfileId, (this.historyRevision.get(scopedProfileId) ?? 0) + 1);
    [...this.reservations.values()]
      .filter((reservation) => reservation.profileId === scopedProfileId)
      .forEach((reservation) => this.reservations.delete(reservation.reservationId));
  }
}

export class FairnessStore extends IndexedDbFairnessStore {}
