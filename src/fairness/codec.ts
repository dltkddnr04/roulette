import { MAX_MARBLES } from '../utils/participants';
import type { Seed } from '../utils/random';
import {
  FAIRNESS_DATA_VERSION,
  FAIRNESS_MAX_INPUT_LENGTH,
  FAIRNESS_MAX_NAME_LENGTH,
  FAIRNESS_MAX_REASON_LENGTH,
  type FairnessDrawConfirmedEvent,
  type FairnessDrawEntrySnapshot,
  type FairnessDrawPreparedEvent,
  type FairnessDrawStatus,
  type FairnessEvent,
  type FairnessExport,
  type FairnessMemberSnapshot,
  type FairnessMode,
  LEGACY_FAIRNESS_DATA_VERSION,
  STRICT_BALANCE_POLICY_ID,
  STRICT_BALANCE_POLICY_VERSION,
} from './model';
import { getPolicyDescriptor } from './policy';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeString(value: unknown, maxLength: number = FAIRNESS_MAX_NAME_LENGTH): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isSeed(value: unknown): value is Seed {
  return (typeof value === 'string' && value.length <= 512) || (typeof value === 'number' && Number.isFinite(value));
}

function invalid(message: string): never {
  throw new Error(`Invalid fairness data: ${message}`);
}

function legacyEntryId(participantId: string): string {
  return `legacy-entry:${participantId}`;
}

// A v1 name containing '+' was a literal name, never a team. Convert the
// two legacy snapshots before running precisely the same v2 validators.
function legacyRoster(value: Record<string, unknown>) {
  if (!Array.isArray(value.participants) || value.participants.length === 0)
    invalid('draw participant snapshot is empty');
  const entries = value.participants.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isSafeString(candidate.participantId, 256) ||
      !Array.isArray(candidate.marbleIds) ||
      candidate.marbleIds.length !== candidate.count ||
      candidate.included !== (candidate.active && !candidate.excluded)
    )
      invalid('draw participant snapshot is invalid');
    return {
      entryId: legacyEntryId(candidate.participantId),
      displayName: candidate.displayName,
      rawInput: candidate.rawInput,
      memberIds: [candidate.participantId],
      weight: candidate.weight,
      count: candidate.count,
      marbleIds: candidate.marbleIds,
    };
  });
  return { members: value.participants, entries };
}

function legacyWinner(candidate: unknown) {
  if (typeof candidate === 'string') {
    if (!isSafeString(candidate, 256)) invalid('draw winner is invalid');
    return {
      entryId: legacyEntryId(candidate),
      entryDisplayName: candidate,
      members: [{ participantId: candidate, displayName: candidate }],
    };
  }
  if (!isRecord(candidate) || !isSafeString(candidate.participantId, 256) || !isSafeString(candidate.displayName))
    invalid('draw winner is invalid');
  if (candidate.marbleId !== undefined && (!isSafeInteger(candidate.marbleId) || candidate.marbleId < 0))
    invalid('draw winner marble is invalid');
  return {
    entryId: legacyEntryId(candidate.participantId),
    entryDisplayName: candidate.displayName,
    ...(candidate.marbleId === undefined ? {} : { marbleId: candidate.marbleId }),
    members: [{ participantId: candidate.participantId, displayName: candidate.displayName }],
  };
}

type EventHeader = Pick<FairnessEvent, 'eventId' | 'timestamp' | 'version'>;

function validateMemberSnapshot(candidate: unknown): FairnessMemberSnapshot {
  if (!isRecord(candidate)) invalid('draw member snapshot is invalid');
  if (
    !isSafeString(candidate.participantId, 256) ||
    !isSafeString(candidate.displayName) ||
    typeof candidate.active !== 'boolean' ||
    typeof candidate.excluded !== 'boolean' ||
    typeof candidate.included !== 'boolean' ||
    !isSafeInteger(candidate.effectiveBalance) ||
    candidate.effectiveBalance < 0
  ) {
    invalid('draw member snapshot is invalid');
  }
  return {
    participantId: candidate.participantId,
    displayName: candidate.displayName,
    active: candidate.active,
    excluded: candidate.excluded,
    included: candidate.included,
    effectiveBalance: candidate.effectiveBalance,
  };
}

function validateEntrySnapshot(candidate: unknown, owners: Map<string, string | null>): FairnessDrawEntrySnapshot {
  if (!isRecord(candidate)) invalid('draw entry snapshot is invalid');
  if (
    !isSafeString(candidate.entryId, 256) ||
    !isSafeString(candidate.displayName) ||
    typeof candidate.rawInput !== 'string' ||
    candidate.rawInput.length > FAIRNESS_MAX_INPUT_LENGTH ||
    !Array.isArray(candidate.memberIds) ||
    candidate.memberIds.length === 0 ||
    !isFiniteNumber(candidate.weight) ||
    candidate.weight <= 0 ||
    !isSafeInteger(candidate.count) ||
    candidate.count <= 0 ||
    !Array.isArray(candidate.marbleIds) ||
    candidate.marbleIds.length !== candidate.count
  ) {
    invalid('draw entry snapshot is invalid');
  }
  // Member keys were validated once on admission. The same map checks
  // foreign IDs, duplicates inside a team and duplicates across entries.
  for (const id of candidate.memberIds) {
    const owner = owners.get(id);
    if (owner === undefined || owner === candidate.entryId) invalid('draw entry snapshot is invalid');
    if (owner !== null) invalid('draw member appears in multiple entries');
    owners.set(id, candidate.entryId);
  }
  return {
    entryId: candidate.entryId,
    displayName: candidate.displayName,
    rawInput: candidate.rawInput,
    memberIds: candidate.memberIds.slice(),
    weight: candidate.weight,
    count: candidate.count,
    marbleIds: candidate.marbleIds.slice(),
  };
}

function decodeDrawFields(value: Record<string, unknown>) {
  const {
    drawId,
    epochId,
    seed,
    mapIndex,
    mapTitle,
    rawParticipantInputs,
    winnerRange,
    skillsEnabled,
    fairnessEnabledAtDraw,
    policy,
  } = value;
  if (
    !isSafeString(drawId, 256) ||
    !isSafeString(epochId, 256) ||
    !isSeed(seed) ||
    !isSafeInteger(mapIndex) ||
    mapIndex < 0 ||
    !isSafeString(mapTitle) ||
    !Array.isArray(rawParticipantInputs) ||
    !isRecord(winnerRange) ||
    !isSafeInteger(winnerRange.start) ||
    !isSafeInteger(winnerRange.end) ||
    winnerRange.start < 0 ||
    winnerRange.end < winnerRange.start ||
    typeof skillsEnabled !== 'boolean' ||
    typeof fairnessEnabledAtDraw !== 'boolean' ||
    !isRecord(policy) ||
    policy.id !== STRICT_BALANCE_POLICY_ID ||
    policy.version !== STRICT_BALANCE_POLICY_VERSION
  )
    invalid('draw preparation is invalid');
  for (const input of rawParticipantInputs) {
    if (typeof input !== 'string' || input.length > FAIRNESS_MAX_INPUT_LENGTH) invalid('draw preparation is invalid');
  }
  return {
    drawId,
    epochId,
    seed,
    mapIndex,
    mapTitle,
    rawParticipantInputs: rawParticipantInputs.slice(),
    winnerRange: { start: winnerRange.start, end: winnerRange.end },
    skillsEnabled,
    fairnessEnabledAtDraw,
    policy: getPolicyDescriptor(),
  };
}

function validateMarbleMapping(entries: readonly FairnessDrawEntrySnapshot[], end: number): void {
  const totalCount = entries.reduce((total, entry) => total + entry.count, 0);
  if (!Number.isSafeInteger(totalCount) || end >= totalCount) invalid('draw marble mapping is invalid');
  // IDs in [0, totalCount) must form a permutation. Bound the fast
  // path even when an import predates the current per-round limit.
  const seen = totalCount <= MAX_MARBLES ? new Uint8Array(totalCount) : new Set<number>();
  for (const entry of entries) {
    for (const id of entry.marbleIds) {
      if (!isSafeInteger(id) || id < 0) invalid('draw entry snapshot is invalid');
      if (id >= totalCount) invalid('draw marble mapping is invalid');
      if (seen instanceof Set) {
        if (seen.has(id)) invalid('draw marble mapping is not unique');
        seen.add(id);
      } else {
        if (seen[id]) invalid('draw marble mapping is not unique');
        seen[id] = 1;
      }
    }
  }
}

function decodePreparation(value: Record<string, unknown>, base: EventHeader): FairnessDrawPreparedEvent {
  const fields = decodeDrawFields(value);
  const roster = value.version === LEGACY_FAIRNESS_DATA_VERSION ? legacyRoster(value) : value;
  if (!Array.isArray(roster.members) || roster.members.length === 0 || !Array.isArray(roster.entries))
    invalid('draw preparation is invalid');
  const members: FairnessMemberSnapshot[] = [];
  const owners = new Map<string, string | null>();
  for (const candidate of roster.members) {
    const member = validateMemberSnapshot(candidate);
    if (owners.has(member.participantId)) invalid('draw member snapshot must be unique');
    members.push(member);
    owners.set(member.participantId, null);
  }
  const entries: FairnessDrawEntrySnapshot[] = [];
  const seen = new Set<string>();
  for (const candidate of roster.entries) {
    const entry = validateEntrySnapshot(candidate, owners);
    if (seen.has(entry.entryId)) invalid('draw entry snapshot must be unique');
    entries.push(entry);
    seen.add(entry.entryId);
  }
  if (!entries.length) invalid('draw entry snapshot must be unique');
  validateMarbleMapping(entries, fields.winnerRange.end);
  return {
    ...base,
    type: 'drawPrepared',
    ...fields,
    members,
    entries,
  };
}

function decodeConfirmation(value: Record<string, unknown>, base: EventHeader): FairnessDrawConfirmedEvent {
  if (!isSafeString(value.drawId, 256) || !Array.isArray(value.winners) || value.winners.length === 0)
    invalid('draw confirmation is invalid');

  const winners = Array.from(value.winners, (raw) => {
    const candidate = value.version === LEGACY_FAIRNESS_DATA_VERSION ? legacyWinner(raw) : raw;
    if (!isRecord(candidate) || !isSafeString(candidate.entryId, 256) || !isSafeString(candidate.entryDisplayName))
      invalid('draw winner is invalid');
    if (candidate.marbleId !== undefined && (!isSafeInteger(candidate.marbleId) || candidate.marbleId < 0))
      invalid('draw winner marble is invalid');
    if (!Array.isArray(candidate.members) || candidate.members.length === 0) invalid('draw winner members are invalid');
    const members = Array.from(candidate.members, (member) => {
      if (!isRecord(member) || !isSafeString(member.participantId, 256) || !isSafeString(member.displayName))
        invalid('draw winner member is invalid');
      return { participantId: member.participantId, displayName: member.displayName };
    });
    if (members.length > 1 && new Set(members.map((member) => member.participantId)).size !== members.length)
      invalid('draw winner members must be unique');
    return {
      entryId: candidate.entryId,
      entryDisplayName: candidate.entryDisplayName,
      ...(candidate.marbleId === undefined ? {} : { marbleId: candidate.marbleId }),
      members,
    };
  });
  return { ...base, type: 'drawConfirmed', drawId: value.drawId, winners };
}

function decodeParticipant(value: Record<string, unknown>, base: EventHeader): FairnessEvent {
  switch (value.type) {
    case 'participantDiscovered':
      if (!isSafeString(value.participantId, 256) || !isSafeString(value.displayName))
        invalid('participant discovery is invalid');
      if (typeof value.active !== 'boolean' || typeof value.excluded !== 'boolean')
        invalid('participant status is invalid');
      return {
        ...base,
        type: value.type,
        participantId: value.participantId,
        displayName: value.displayName,
        active: value.active,
        excluded: value.excluded,
      };
    case 'participantRenamed':
      if (!isSafeString(value.participantId, 256) || !isSafeString(value.displayName))
        invalid('participant rename is invalid');
      if (
        value.rawInput !== undefined &&
        (typeof value.rawInput !== 'string' || value.rawInput.length > FAIRNESS_MAX_INPUT_LENGTH)
      )
        invalid('participant rename input is invalid');
      return {
        ...base,
        type: value.type,
        participantId: value.participantId,
        displayName: value.displayName,
        ...(value.rawInput === undefined ? {} : { rawInput: value.rawInput }),
      };
    case 'participantParticipationChanged':
      if (!isSafeString(value.participantId, 256) || typeof value.active !== 'boolean')
        invalid('participant participation is invalid');
      return { ...base, type: value.type, participantId: value.participantId, active: value.active };
    case 'participantInactive':
      if (!isSafeString(value.participantId, 256)) invalid('inactive participant is invalid');
      return { ...base, type: value.type, participantId: value.participantId };
    case 'participantExclusionChanged':
      if (!isSafeString(value.participantId, 256) || typeof value.excluded !== 'boolean')
        invalid('participant exclusion is invalid');
      return { ...base, type: value.type, participantId: value.participantId, excluded: value.excluded };
    default:
      invalid('unsupported event type');
  }
}

export function validateFairnessEvent(value: unknown): FairnessEvent {
  if (!isRecord(value)) invalid('event must be an object');

  if (value.version !== LEGACY_FAIRNESS_DATA_VERSION && value.version !== FAIRNESS_DATA_VERSION)
    invalid('unsupported event version');
  if (!isSafeString(value.eventId, 256)) invalid('eventId is invalid');
  if (!isFiniteNumber(value.timestamp) || value.timestamp < 0) invalid('timestamp is invalid');
  if (!isSafeString(value.type, 80)) invalid('event type is invalid');
  const base = { version: FAIRNESS_DATA_VERSION, eventId: value.eventId, timestamp: value.timestamp } as const;
  switch (value.type) {
    case 'epochStarted':
      if (!isSafeString(value.epochId, 256)) invalid('epochId is invalid');
      return { ...base, type: value.type, epochId: value.epochId };

    case 'drawPrepared':
      return decodePreparation(value, base);
    case 'drawConfirmed':
      return decodeConfirmation(value, base);
    case 'drawFailed':
    case 'drawCancelled':
      if (!isSafeString(value.drawId, 256) || !isSafeString(value.reason, FAIRNESS_MAX_REASON_LENGTH))
        invalid('draw failure is invalid');
      return { ...base, type: value.type, drawId: value.drawId, reason: value.reason };
    case 'drawVoided':
      if (!isSafeString(value.drawId, 256)) invalid('draw void is invalid');
      if (value.reason !== undefined && !isSafeString(value.reason, FAIRNESS_MAX_REASON_LENGTH))
        invalid('draw void reason is invalid');
      return {
        ...base,
        type: value.type,
        drawId: value.drawId,
        ...(value.reason === undefined ? {} : { reason: value.reason }),
      };

    default:
      return decodeParticipant(value, base);
  }
}
export function validateFairnessExport(value: unknown): FairnessExport {
  if (!isRecord(value)) invalid('export must be an object');
  if (value.version !== LEGACY_FAIRNESS_DATA_VERSION && value.version !== FAIRNESS_DATA_VERSION)
    invalid('unsupported export version');
  const mode = value.mode === undefined ? 'simple' : value.mode;
  if (mode !== 'simple' && mode !== 'complete') invalid('mode is invalid');
  let profile: { name: string; createdAt?: number; updatedAt?: number } | undefined;
  if (value.profile !== undefined) {
    if (!isRecord(value.profile) || !isSafeString(value.profile.name, 256)) invalid('profile is invalid');
    const createdAt = value.profile.createdAt;
    const updatedAt = value.profile.updatedAt;
    if (createdAt !== undefined && (!isFiniteNumber(createdAt) || createdAt < 0)) invalid('profile is invalid');
    if (updatedAt !== undefined && (!isFiniteNumber(updatedAt) || updatedAt < 0)) invalid('profile is invalid');
    profile = {
      name: value.profile.name.trim(),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    };
  }
  if (!Array.isArray(value.events)) invalid('events must be an array');
  const events: FairnessEvent[] = [];
  for (const event of value.events) events.push(validateFairnessEvent(event));
  validateFairnessEventSequence(events);
  return { version: FAIRNESS_DATA_VERSION, mode, ...(profile ? { profile } : {}), events };
}

function verifyWinnerSnapshots(prepared: FairnessDrawPreparedEvent, confirmation: FairnessDrawConfirmedEvent): void {
  const byId =
    confirmation.winners.length > 1 ? new Map(prepared.entries.map((entry) => [entry.entryId, entry])) : null;
  for (const winner of confirmation.winners) {
    const entry = byId
      ? byId.get(winner.entryId)
      : prepared.entries.find((candidate) => candidate.entryId === winner.entryId);
    if (!entry) invalid('draw winner is not in the prepared entry snapshot');
    if (winner.entryDisplayName !== entry.displayName) invalid('draw winner entry snapshot is inconsistent');
    if (winner.marbleId !== undefined && !entry.marbleIds.includes(winner.marbleId))
      invalid('draw winner marble is not in the prepared participant snapshot');
    // Both ID lists have already been checked for duplicates. Winner order is not significant.
    const members = entry.memberIds.length > 1 ? new Set(entry.memberIds) : null;
    if (
      winner.members.length !== entry.memberIds.length ||
      winner.members.some(({ participantId }) =>
        members ? !members.has(participantId) : entry.memberIds[0] !== participantId
      )
    ) {
      invalid('draw winner member snapshot is inconsistent');
    }
  }
}

/** Check cross-event references after each row has been decoded, even if
 * the rows arrived in separate pages of the same database snapshot. */
export function validateFairnessEventSequence(events: readonly FairnessEvent[]): void {
  const eventIds = new Set<string>();
  const epochs = new Set<string>();
  const participants = new Set<string>();
  const draws = new Map<string, FairnessDrawPreparedEvent | Exclude<FairnessDrawStatus, 'prepared'>>();
  for (const event of events) {
    if (eventIds.has(event.eventId)) invalid('eventId must be unique');
    eventIds.add(event.eventId);
    switch (event.type) {
      case 'epochStarted':
        if (epochs.has(event.epochId)) invalid('epochId must be unique');
        epochs.add(event.epochId);
        break;
      case 'participantDiscovered':
        if (participants.has(event.participantId)) invalid('participantId must be unique');
        participants.add(event.participantId);
        break;
      case 'participantRenamed':
      case 'participantParticipationChanged':
      case 'participantInactive':
      case 'participantExclusionChanged':
        if (!participants.has(event.participantId)) invalid('participant event references an unknown participant');
        break;
      case 'drawPrepared':
        if (!epochs.has(event.epochId)) invalid('draw references an unknown epoch');
        if (draws.has(event.drawId)) invalid('drawId must be unique');
        event.members.forEach((member) => {
          if (!participants.has(member.participantId)) invalid('draw references an unknown participant');
        });
        draws.set(event.drawId, event);
        break;
      case 'drawConfirmed': {
        const prepared = draws.get(event.drawId);
        if (typeof prepared !== 'object') invalid('draw confirmation references a non-prepared draw');
        verifyWinnerSnapshots(prepared, event);
        draws.set(event.drawId, 'confirmed');
        break;
      }
      case 'drawFailed':
      case 'drawCancelled':
        if (typeof draws.get(event.drawId) !== 'object') invalid('draw terminal event references a non-prepared draw');
        draws.set(event.drawId, event.type === 'drawFailed' ? 'failed' : 'cancelled');
        break;
      case 'drawVoided':
        if (draws.get(event.drawId) !== 'confirmed') invalid('only confirmed draws can be voided');
        draws.set(event.drawId, 'voided');
        break;
    }
  }
}

export function createFairnessExport(
  events: readonly FairnessEvent[],
  mode: FairnessMode,
  profile?: Readonly<{ name: string; createdAt?: number; updatedAt?: number }>
): FairnessExport {
  return validateFairnessExport({ version: FAIRNESS_DATA_VERSION, mode, ...(profile ? { profile } : {}), events });
}
