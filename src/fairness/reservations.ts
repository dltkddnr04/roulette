import {
  FAIRNESS_DATA_VERSION,
  FAIRNESS_SIMULATION_RULESET_VERSION,
  type FairnessDrawPreparedEvent,
  validateFairnessEvent,
} from '../fairness';
import type { Seed } from '../utils/random';
import { type FairnessSearchContext, matchesSearchKey } from './context';
import type { DiagnosticSink } from './contracts';
import type { PreparedDrawDraft } from './draw';
import type { FairnessJournal } from './journal';
import type { FairnessDrawOwnership } from './ownership';
import { reservationMatchesDraw } from './reservationValidation';
import { profileMatches, sameReservationIdentity } from './storage/records';
import type { FairnessEventStore, FairnessReservationIdentity, FairnessReservationRecord } from './storage/types';

export type DurableFairnessReservation = FairnessReservationRecord &
  Readonly<{
    draft: PreparedDrawDraft;
  }>;

export type ClaimedFairnessReservation = {
  reservationId: string;
  identity: FairnessReservationIdentity;
  event: FairnessDrawPreparedEvent;
  ownership: FairnessDrawOwnership;
};

export function getReservationIdentity(reservation: FairnessReservationRecord): FairnessReservationIdentity {
  return {
    profileId: reservation.profileId,
    reservationId: reservation.reservationId,
    drawId: reservation.drawId,
    key: reservation.key,
    seed: reservation.seed,
    rulesetVersion: reservation.rulesetVersion,
  };
}

function normalizeReservation(record: FairnessReservationRecord): FairnessReservationRecord {
  return { ...record, state: record.state ?? 'ready', rulesetVersion: record.rulesetVersion ?? 0 };
}

/** Decode into the same canonical shape as an imported prepared event.
 * Unknown fields must not reach the journal via the recovery path. */
function decodeReservation(reservation: FairnessReservationRecord): DurableFairnessReservation | null {
  const value = reservation.draft;
  if (!value || typeof value !== 'object') return null;
  try {
    const event = validateFairnessEvent({
      ...(value as Record<string, unknown>),
      version: FAIRNESS_DATA_VERSION,
      eventId: 'reservation-validation',
      timestamp: 0,
      type: 'drawPrepared',
      drawId: reservation.drawId,
    });
    if (event.type !== 'drawPrepared' || event.seed !== reservation.seed) return null;
    const { type: _type, eventId: _id, version: _version, timestamp: _time, drawId: _drawId, ...draft } = event;
    return { ...reservation, draft };
  } catch {
    return null;
  }
}

/** A cancelled recovery becomes part of the exportable log. It must
 * satisfy the same references as a normally prepared draw. */
function canRecover(record: DurableFairnessReservation, journal: FairnessJournal): boolean {
  const prepared = journal.prepared(record.drawId);
  if (prepared) return prepared.seed === record.seed;
  const { epochs } = journal.projection;
  if (!epochs.some((epoch) => epoch.id === record.draft.epochId)) return false;
  return record.draft.members.every((member) => journal.participant(member.participantId) !== undefined);
}

export type ReservationSnapshot = { records: readonly FairnessReservationRecord[]; quarantined: boolean };
export type ReservationReview = {
  ready: Map<string, DurableFairnessReservation>;
  interrupted: DurableFairnessReservation[];
  blocked: boolean;
  outdated: FairnessReservationRecord[];
  terminal: FairnessReservationRecord[];
};

/**
 * Apply one precedence order at startup, on peer updates and under the
 * recovery lock. No reads, writes or changes to the journal during review.
 * Old rulesets can be cancelled, but can never supply a new physical draw.
 */
export function reviewReservations(snapshot: ReservationSnapshot, journal: FairnessJournal): ReservationReview {
  const ready = new Map<string, DurableFairnessReservation>();
  const interrupted: DurableFairnessReservation[] = [];
  const outdated: FairnessReservationRecord[] = [];
  const terminal: FairnessReservationRecord[] = [];
  const taken = new Set<string>();
  let blocked = snapshot.quarantined;
  for (const raw of snapshot.records) {
    const reservation = normalizeReservation(raw);
    if (journal.hasTerminal(reservation.drawId)) {
      terminal.push(reservation);
      continue;
    }
    const prepared = journal.prepared(reservation.drawId);
    if (reservation.state === 'claimed' || prepared) {
      taken.add(reservation.key);
      blocked = true;
      const valid = decodeReservation(reservation);
      if (valid && canRecover(valid, journal)) interrupted.push(valid);
      continue;
    }
    const valid =
      reservation.state === 'ready' && reservation.rulesetVersion === FAIRNESS_SIMULATION_RULESET_VERSION
        ? decodeReservation(reservation)
        : null;
    if (!valid) {
      outdated.push(reservation);
      continue;
    }
    const existing = ready.get(reservation.key);
    if (!existing || existing.reservationId.localeCompare(reservation.reservationId) > 0) {
      ready.set(reservation.key, valid);
      if (existing) outdated.push(existing);
    } else outdated.push(reservation);
  }
  for (const key of taken) {
    const duplicate = ready.get(key);
    if (duplicate) {
      outdated.push(duplicate);
      ready.delete(key);
    }
  }
  return { ready, interrupted, blocked, outdated, terminal };
}

/** Ready reservations are replaceable. A live claim belongs exclusively to
 * its draw owner until it is durably finalized or recovered. */
export class ReservationCatalog {
  private readonly ready = new Map<string, DurableFairnessReservation>();
  private readonly verified = new WeakSet<DurableFairnessReservation>();
  private readonly cleanups = new Map<
    string,
    {
      identity: FairnessReservationIdentity;
      terminal: boolean;
      done: Promise<void>;
    }
  >();
  private version = 0;
  private readonly writes = new WeakMap<FairnessSearchContext, Map<Seed | null, Promise<DurableFairnessReservation>>>();
  readonly claimed = new Map<string, ClaimedFairnessReservation>();

  constructor(
    private readonly store: FairnessEventStore,
    private readonly publish: () => void,
    private readonly diagnostic: DiagnosticSink
  ) {}

  get revision(): number {
    return this.version;
  }

  get canClaim(): boolean {
    // An injected event-only store cannot exclude a peer using a bare ready
    // row. Use the journal path until the full reservation lifecycle exists.
    return !!(
      this.store.reserve &&
      this.store.loadReservations &&
      this.store.claimReservation &&
      this.store.discardReadyReservation
    );
  }

  get ownsDraw(): boolean {
    for (const claim of this.claimed.values()) if (claim.ownership.isActive()) return true;
    return false;
  }

  async read(profile: string): Promise<ReservationSnapshot> {
    const records = (await this.store.loadReservations?.(profile)) ?? [];
    const quarantined = (await this.store.hasQuarantinedClaimedReservations?.(profile)) ?? false;
    return { records: records.filter((record) => profileMatches(record, profile)), quarantined };
  }

  private reusable(
    context: FairnessSearchContext,
    reservation: DurableFairnessReservation,
    journal: FairnessJournal
  ): boolean {
    if (this.verified.has(reservation)) return true;
    if (!reservationMatchesDraw(context, reservation, journal)) return false;
    this.verified.add(reservation);
    return true;
  }

  find(
    context: FairnessSearchContext,
    journal: FairnessJournal,
    requestedSeed: Seed,
    allowPersistedSeed = false
  ): DurableFairnessReservation | null {
    let fallback: DurableFairnessReservation | null = null;
    for (const reservation of this.ready.values()) {
      if (!matchesSearchKey(context, reservation.key) || !this.reusable(context, reservation, journal)) continue;
      if (context.mustSearch || reservation.seed === requestedSeed) return reservation;
      if (allowPersistedSeed) fallback ??= reservation;
    }
    return fallback;
  }

  /** The context object already owns the serialized policy key. Reuse its
   * identity instead of copying and hashing a large JSON string per write. */
  coalesceWrite(
    context: FairnessSearchContext,
    seed: Seed,
    write: () => Promise<DurableFairnessReservation>
  ): Promise<DurableFairnessReservation> {
    const key = context.mustSearch ? null : seed;
    let group = this.writes.get(context);
    if (!group) {
      group = new Map();
      this.writes.set(context, group);
    }
    const pending = group.get(key);
    if (pending) return pending;
    const job = write().finally(() => group.delete(key));
    group.set(key, job);
    return job;
  }

  /** Select a canonical record from the read taken while holding the write lock.
   * A changed physical seed invalidates only a strict fast-path reservation. */
  selectForWrite(
    records: readonly FairnessReservationRecord[],
    context: FairnessSearchContext,
    journal: FairnessJournal,
    seed: Seed
  ): DurableFairnessReservation | null {
    let selected: DurableFairnessReservation | null = null;
    for (const raw of records) {
      if (!matchesSearchKey(context, raw.key)) continue;
      const record = normalizeReservation(raw);
      if (record.state !== 'ready') continue;
      const valid =
        record.rulesetVersion === FAIRNESS_SIMULATION_RULESET_VERSION && (context.mustSearch || record.seed === seed)
          ? decodeReservation(record)
          : null;
      if (!valid || !this.reusable(context, valid, journal)) {
        this.discard(record);
        continue;
      }
      if (selected && selected.reservationId.localeCompare(record.reservationId) <= 0) this.discard(record);
      else {
        if (selected) this.discard(selected);
        selected = valid;
      }
    }
    if (selected) this.remember(selected);
    return selected;
  }

  remember(reservation: DurableFairnessReservation) {
    this.verified.add(reservation);
    this.ready.set(reservation.reservationId, reservation);
    this.version++;
  }

  remove(id: string) {
    if (this.ready.delete(id)) this.version++;
  }

  clear(discard = false): void {
    if (discard) for (const reservation of this.ready.values()) this.discard(reservation);
    this.ready.clear();
    this.version++;
  }

  discardOtherSeeds(context: FairnessSearchContext, seed: Seed) {
    for (const item of this.ready.values()) {
      if (matchesSearchKey(context, item.key) && item.seed !== seed) {
        this.remove(item.reservationId);
        this.discard(item);
      }
    }
  }

  discard(record: FairnessReservationRecord): void {
    this.cleanup(record, false);
  }

  // Multiple readers may encounter the same obsolete row. Retain its
  // identity only, and never let failed maintenance block a valid draw.
  private cleanup(record: FairnessReservationRecord, terminal: boolean): void {
    const id = record.reservationId;
    const previous = this.cleanups.get(id);
    if (previous && previous.terminal === terminal && sameReservationIdentity(record, previous.identity)) return;
    const identity = getReservationIdentity(record);
    const done = this.removeObsolete(identity, terminal, previous?.done).finally(() => {
      if (this.cleanups.get(id)?.done === done) this.cleanups.delete(id);
    });
    this.cleanups.set(id, { identity, terminal, done });
  }

  private async removeObsolete(identity: FairnessReservationIdentity, terminal: boolean, previous?: Promise<void>) {
    try {
      if (previous) await previous;
      const id = identity.reservationId;
      if (terminal) await this.store.removeReservation?.(id, identity);
      else if ((await this.store.discardReadyReservation?.(id, identity)) === 'discarded') this.publish();
    } catch {
      // The next reconciliation can retry. An unconditional delete would
      // race both a new claim and a reused reservation ID.
    }
  }

  async drain(): Promise<void> {
    await Promise.all(Array.from(this.cleanups.values(), (entry) => entry.done));
  }

  reconcile(review: ReservationReview): boolean {
    for (const record of review.terminal) this.cleanup(record, true);
    for (const record of review.outdated) {
      this.discard(record);
      const kept = review.ready.get(record.key);
      if (kept)
        this.diagnostic('reservation.duplicate-discard', {
          key: record.key,
          keptReservationId: kept.reservationId,
          discardedReservationId: record.reservationId,
        });
      else if (record.rulesetVersion !== FAIRNESS_SIMULATION_RULESET_VERSION)
        this.diagnostic('reservation.ruleset-stale', {
          reservationId: record.reservationId,
          key: record.key,
          rulesetVersion: record.rulesetVersion,
          expectedRulesetVersion: FAIRNESS_SIMULATION_RULESET_VERSION,
        });
    }
    const changed =
      review.ready.size !== this.ready.size ||
      Array.from(this.ready.values()).some((old) => {
        const next = review.ready.get(old.key);
        return !next || !sameReservationIdentity(old, next);
      });
    if (changed) {
      this.clear();
      for (const record of review.ready.values()) this.ready.set(record.reservationId, record);
    }
    return changed;
  }
}
