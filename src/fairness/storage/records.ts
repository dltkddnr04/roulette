import { type FairnessDrawPreparedEvent, type FairnessProfile, validateFairnessEvent } from '../../fairness';
import { DEFAULT_FAIRNESS_PROFILE_ID } from './constants';
import type { FairnessReservationIdentity, FairnessReservationRecord, FairnessReservationTerminalEvent } from './types';

export function profileIdOrDefault(profileId: string | undefined): string {
  return profileId?.trim() ? profileId : DEFAULT_FAIRNESS_PROFILE_ID;
}

export function profileMatches(value: unknown, profileId: string): boolean {
  if (!value || typeof value !== 'object') return true;
  const recordProfileId = (value as { profileId?: unknown }).profileId;
  return (
    profileIdOrDefault(typeof recordProfileId === 'string' ? recordProfileId : undefined) ===
    profileIdOrDefault(profileId)
  );
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function storageUnavailable(): Error {
  return new Error('Fairness storage is unavailable');
}

export function sameReservationIdentity(
  reservation: FairnessReservationRecord,
  expected: FairnessReservationIdentity
): boolean {
  return (
    profileIdOrDefault(reservation.profileId) === profileIdOrDefault(expected.profileId) &&
    reservation.reservationId === expected.reservationId &&
    reservation.drawId === expected.drawId &&
    reservation.key === expected.key &&
    reservation.seed === expected.seed &&
    reservation.rulesetVersion === expected.rulesetVersion
  );
}

export function validateReservationEvents(
  preparedEvent: FairnessDrawPreparedEvent,
  terminalEvent: FairnessReservationTerminalEvent
): { preparedEvent: FairnessDrawPreparedEvent; terminalEvent: FairnessReservationTerminalEvent } {
  const prepared = validateFairnessEvent(preparedEvent);
  const terminal = validateFairnessEvent(terminalEvent);
  if (prepared.type !== 'drawPrepared') throw new Error('Fairness prepared event is invalid');
  if (terminal.type !== 'drawConfirmed' && terminal.type !== 'drawFailed' && terminal.type !== 'drawCancelled') {
    throw new Error('Fairness terminal event is invalid');
  }
  if (prepared.drawId !== terminal.drawId) throw new Error('Fairness reservation event identity is invalid');
  return { preparedEvent: prepared, terminalEvent: terminal };
}

function validMarbles(value: unknown): value is readonly number[] {
  if (!Array.isArray(value)) return false;
  for (const id of value) if (!Number.isSafeInteger(id) || id < 0) return false;
  return true;
}

function validEntries(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (const id of value) if (typeof id !== 'string') return false;
  return true;
}

/** The transaction owns these values. IndexedDB has already detached them
 * from the stored row. Never serialize the whole draft to inspect a claim. */
export function readStoredReservation(value: unknown): FairnessReservationRecord {
  if (!value || typeof value !== 'object') throw new Error('Fairness reservation is corrupt');
  const candidate = value as Partial<FairnessReservationRecord>;
  const rawProfileId = (value as { profileId?: unknown }).profileId;
  if (
    rawProfileId !== undefined &&
    (typeof rawProfileId !== 'string' || rawProfileId.trim().length === 0 || rawProfileId.length > 256)
  ) {
    throw new Error('Fairness reservation is corrupt');
  }
  if (
    typeof candidate.reservationId !== 'string' ||
    typeof candidate.drawId !== 'string' ||
    typeof candidate.key !== 'string' ||
    (typeof candidate.seed !== 'string' && (typeof candidate.seed !== 'number' || !Number.isFinite(candidate.seed))) ||
    !validMarbles(candidate.winnerMarbleIds) ||
    !validEntries(candidate.winnerEntryIds) ||
    candidate.draft === undefined
  ) {
    throw new Error('Fairness reservation is corrupt');
  }
  const rulesetVersion = candidate.rulesetVersion === undefined ? 0 : candidate.rulesetVersion;
  if (!Number.isSafeInteger(rulesetVersion) || rulesetVersion < 0) {
    throw new Error('Fairness reservation is corrupt');
  }
  const state = candidate.state === undefined ? 'ready' : candidate.state;
  if (state !== 'ready' && state !== 'claimed') {
    throw new Error('Fairness reservation is corrupt');
  }
  const claimedAt = candidate.claimedAt;
  if (claimedAt !== undefined && (typeof claimedAt !== 'number' || !Number.isFinite(claimedAt) || claimedAt < 0)) {
    throw new Error('Fairness reservation is corrupt');
  }
  return {
    profileId: rawProfileId === undefined ? DEFAULT_FAIRNESS_PROFILE_ID : (rawProfileId as string),
    reservationId: candidate.reservationId,
    drawId: candidate.drawId,
    key: candidate.key,
    seed: candidate.seed,
    winnerMarbleIds: candidate.winnerMarbleIds,
    winnerEntryIds: candidate.winnerEntryIds,
    rulesetVersion,
    state,
    ...(claimedAt === undefined ? {} : { claimedAt }),
    draft: candidate.draft,
  };
}

/** Detach only mutable fields at the public input or in-memory read boundary.
 * The large serialized policy key is an immutable string. */
export function copyReservation(record: FairnessReservationRecord): FairnessReservationRecord {
  return {
    ...record,
    winnerMarbleIds: record.winnerMarbleIds.slice(),
    winnerEntryIds: record.winnerEntryIds.slice(),
    draft: clone(record.draft),
  };
}

export function validateProfile(value: unknown): FairnessProfile {
  if (!value || typeof value !== 'object') throw new Error('Fairness profile is corrupt');
  const candidate = value as Partial<FairnessProfile>;
  if (
    typeof candidate.id !== 'string' ||
    candidate.id.trim().length === 0 ||
    candidate.id.length > 256 ||
    typeof candidate.name !== 'string' ||
    candidate.name.trim().length === 0 ||
    candidate.name.length > 256 ||
    typeof candidate.createdAt !== 'number' ||
    !Number.isFinite(candidate.createdAt) ||
    typeof candidate.updatedAt !== 'number' ||
    !Number.isFinite(candidate.updatedAt)
  ) {
    throw new Error('Fairness profile is corrupt');
  }
  return {
    id: candidate.id,
    name: candidate.name.trim(),
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
  };
}

export function readProfiles(records: readonly unknown[]): FairnessProfile[] {
  const profiles: FairnessProfile[] = [];
  for (const record of records) {
    try {
      profiles.push(validateProfile(record));
    } catch {
      // Bad metadata never prevents recovery of unrelated event histories.
    }
  }
  return profiles.sort(profileOrder);
}

export function profileOrder(left: FairnessProfile, right: FairnessProfile): number {
  return left.createdAt - right.createdAt || left.id.localeCompare(right.id);
}

/** A retry may observe a claim made after the original reserve. Never replace it. */
export function isReservationRetry(existing: unknown, incoming: FairnessReservationRecord): boolean {
  if (existing === undefined) return false;
  const stored = readStoredReservation(existing);
  if (!sameReservationIdentity(stored, incoming)) throw new Error('Fairness reservation already exists');
  const comparable =
    incoming.state === 'ready' && stored.state === 'claimed'
      ? { ...stored, state: 'ready' as const, claimedAt: undefined }
      : stored;
  if (JSON.stringify(comparable) !== JSON.stringify(incoming)) throw new Error('Fairness reservation already exists');
  return true;
}
