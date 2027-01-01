import { validateFairnessEvent } from './codec';
import {
  FAIRNESS_DATA_VERSION,
  type FairnessCurrentEpoch,
  type FairnessDrawConfirmedEvent,
  type FairnessDrawEntrySnapshot,
  type FairnessDrawPreparedEvent,
  type FairnessDrawVoidedEvent,
  type FairnessEpochProjection,
  type FairnessEpochStartedEvent,
  type FairnessEvent,
  type FairnessMemberSnapshot,
  type FairnessParticipantDiscoveredEvent,
  type FairnessParticipantInactiveEvent,
  type FairnessParticipantParticipationChangedEvent,
  type FairnessProjectedDraw,
  type FairnessProjectedParticipant,
  type FairnessProjection,
  type FairnessWinnerSnapshot,
  LEGACY_FAIRNESS_DATA_VERSION,
} from './model';

type ReplayIndex = {
  participants: Map<string, FairnessProjectedParticipant>;
  epochs: Map<string, FairnessEpochProjection>;
  draws: Map<string, FairnessProjectedDraw>;
  // Undefined means unknown. Infinity means nobody currently qualifies,
  // which differs from a participant with a zero balance when the first
  // returning member carries a positive previous score.
  minimum?: number;
};

// Match Array.find even when an imported history repeats an id.
function firstById<T>(items: readonly T[], idOf: (item: T) => string): Map<string, T> {
  const lookup = new Map<string, T>();
  for (const item of items) {
    const id = idOf(item);
    if (!lookup.has(id)) lookup.set(id, item);
  }
  return lookup;
}

function indexProjection(projection: FairnessProjection, includeDraws: boolean): ReplayIndex {
  return {
    participants: firstById(projection.participants, (p) => p.id),
    epochs: firstById(projection.epochs, (e) => e.id),
    draws: includeDraws ? firstById(projection.draws, (d) => d.id) : new Map(),
  };
}

function getEpoch(
  projection: FairnessProjection,
  epochId: string | null,
  index?: ReplayIndex
): FairnessEpochProjection | undefined {
  if (index) return epochId ? index.epochs.get(epochId) : undefined;
  return epochId ? projection.epochs.find((epoch) => epoch.id === epochId) : undefined;
}

function getParticipant(
  projection: FairnessProjection,
  participantId: string,
  index?: ReplayIndex
): FairnessProjectedParticipant | undefined {
  if (index) return index.participants.get(participantId);
  return projection.participants.find((participant) => participant.id === participantId);
}

function getBalance(epoch: FairnessEpochProjection | undefined, participantId: string): number {
  return epoch?.balances[participantId] ?? 0;
}

function activeMinimum(
  projection: FairnessProjection,
  epoch: FairnessEpochProjection | undefined,
  index?: ReplayIndex
): number {
  if (index?.minimum !== undefined) return index.minimum === Infinity ? 0 : index.minimum;
  let minimum = Infinity;
  for (const participant of projection.participants) {
    if (participant.active && !participant.excluded) minimum = Math.min(minimum, getBalance(epoch, participant.id));
  }
  if (index) index.minimum = minimum;
  return minimum === Infinity ? 0 : minimum;
}

function getDraw(projection: FairnessProjection, id: string, index?: ReplayIndex): FairnessProjectedDraw | undefined {
  return index ? index.draws.get(id) : projection.draws.find((draw) => draw.id === id);
}

export function copyWinnerSnapshots(winners: readonly FairnessWinnerSnapshot[]): FairnessWinnerSnapshot[] {
  return winners.map((winner) => ({ ...winner, members: winner.members.map((member) => ({ ...member })) }));
}

function uniqueWinners(winners: readonly FairnessWinnerSnapshot[]): FairnessWinnerSnapshot[] {
  const seen = new Set<string>();
  return winners.filter((winner) => {
    if (seen.has(winner.entryId)) return false;
    seen.add(winner.entryId);
    return true;
  });
}

// A single winner usually needs just one lookup. Index only the larger
// groups, and share a replay's participant lookup across multiple draws.
const INDEX_WINNER_THRESHOLD = 8;

function adjustWins(
  projection: FairnessProjection,
  draw: FairnessProjectedDraw,
  winners: readonly FairnessWinnerSnapshot[],
  delta: 1 | -1,
  index?: ReplayIndex
): void {
  const epoch = index ? index.epochs.get(draw.epochId) : projection.epochs.find((item) => item.id === draw.epochId);
  const entries = winners.length >= INDEX_WINNER_THRESHOLD ? firstById(draw.entries, (entry) => entry.entryId) : null;
  let participants = index?.participants;
  let members: Map<string, FairnessMemberSnapshot> | undefined;
  const adjust = (count: number) => (delta === 1 ? count + 1 : Math.max(0, count - 1));

  for (const winner of winners) {
    const entry = entries
      ? entries.get(winner.entryId)
      : draw.entries.find((candidate) => candidate.entryId === winner.entryId);
    if (!entry) continue;
    if (!members && (entries || entry.memberIds.length >= INDEX_WINNER_THRESHOLD)) {
      members = firstById(draw.members, (member) => member.participantId);
      participants ??= firstById(projection.participants, (p) => p.id);
    }
    // Each member counts at most once per winning entry, even in a team.
    const ids = entry.memberIds.length > 1 ? new Set(entry.memberIds) : entry.memberIds;
    for (const id of ids) {
      const participant = participants ? participants.get(id) : getParticipant(projection, id);
      if (!participant) continue;
      participant.actualWins = adjust(participant.actualWins);
      const snapshot = members ? members.get(id) : draw.members.find((candidate) => candidate.participantId === id);
      if (!snapshot?.included || !snapshot.active || snapshot.excluded || !epoch) continue;
      participant.fairnessCountedWins = adjust(participant.fairnessCountedWins);
      epoch.balances[id] = adjust(getBalance(epoch, id));
      epoch.wins[id] = adjust(epoch.wins[id] ?? 0);
      // Delayed confirmation/void can refer to an older epoch. Update
      // only the affected members of the live epoch, including absentees.
      if (epoch.id === projection.currentEpochId) {
        participant.effectiveBalance = epoch.balances[id];
        participant.currentEpochWins = epoch.wins[id];
        if (!participant.active) participant.previousEffectiveBalance = epoch.balances[id];
      }
    }
  }
}

function applyConfirmedDraw(
  projection: FairnessProjection,
  event: FairnessDrawConfirmedEvent,
  index?: ReplayIndex
): void {
  const draw = getDraw(projection, event.drawId, index);
  if (!draw || draw.status !== 'prepared') return;
  const winners = uniqueWinners(event.winners);
  adjustWins(projection, draw, winners, 1, index);
  draw.winners = copyWinnerSnapshots(winners);
  draw.status = 'confirmed';
  draw.confirmedAt = event.timestamp;
}

function applyVoidedDraw(projection: FairnessProjection, event: FairnessDrawVoidedEvent, index?: ReplayIndex): void {
  const draw = getDraw(projection, event.drawId, index);
  if (!draw || draw.status === 'voided') return;
  if (draw.status === 'confirmed') {
    adjustWins(projection, draw, uniqueWinners(draw.winners), -1, index);
  }
  draw.status = 'voided';
  draw.voidedAt = event.timestamp;
}

function emptyProjection(): FairnessProjection {
  return { version: FAIRNESS_DATA_VERSION, participants: [], epochs: [], draws: [], currentEpochId: null };
}

function normalizeEvent(event: FairnessEvent | unknown): FairnessEvent {
  if (typeof event !== 'object' || !event || Array.isArray(event))
    throw new Error('Invalid fairness data: event must be an object');
  return (event as { version?: number }).version === LEGACY_FAIRNESS_DATA_VERSION
    ? validateFairnessEvent(event)
    : (event as FairnessEvent);
}

function startEpoch(projection: FairnessProjection, event: FairnessEpochStartedEvent, index?: ReplayIndex) {
  const epoch: FairnessEpochProjection = {
    id: event.epochId,
    startedAt: event.timestamp,
    balances: Object.create(null) as Record<string, number>,
    wins: Object.create(null) as Record<string, number>,
  };
  projection.participants.forEach((participant) => {
    participant.previousEffectiveBalance = 0;
    participant.effectiveBalance = 0;
    participant.currentEpochWins = 0;
    if (participant.active) epoch.balances[participant.id] = 0;
  });
  projection.epochs.push(epoch);
  if (index && !index.epochs.has(epoch.id)) index.epochs.set(epoch.id, epoch);
  projection.currentEpochId = epoch.id;
}

function discoverParticipant(
  projection: FairnessProjection,
  event: FairnessParticipantDiscoveredEvent,
  index?: ReplayIndex
) {
  if (getParticipant(projection, event.participantId, index)) return;
  const epoch = getEpoch(projection, projection.currentEpochId, index);
  const initialBalance = activeMinimum(projection, epoch, index);
  projection.participants.push({
    id: event.participantId,
    displayName: event.displayName,
    createdAt: event.timestamp,
    active: event.active,
    excluded: event.excluded,
    actualWins: 0,
    fairnessCountedWins: 0,
    currentEpochWins: 0,
    effectiveBalance: event.active && epoch ? initialBalance : 0,
    previousEffectiveBalance: 0,
    participationHistory: [{ timestamp: event.timestamp, active: event.active }],
  });
  if (index) index.participants.set(event.participantId, projection.participants[projection.participants.length - 1]);
  if (epoch && event.active) epoch.balances[event.participantId] = initialBalance;
  if (index && event.active && !event.excluded) index.minimum = initialBalance;
}

function changeParticipation(
  projection: FairnessProjection,
  event: FairnessParticipantInactiveEvent | FairnessParticipantParticipationChangedEvent,
  index?: ReplayIndex
) {
  const participant = getParticipant(projection, event.participantId, index);
  if (!participant) return;
  const nextActive = event.type === 'participantInactive' ? false : event.active;
  const epoch = getEpoch(projection, projection.currentEpochId, index);
  if (participant.active === nextActive) return;
  if (!nextActive) {
    participant.previousEffectiveBalance = getBalance(epoch, participant.id);
    participant.active = false;
    if (index && !participant.excluded && index.minimum === participant.previousEffectiveBalance)
      index.minimum = undefined;
  } else {
    const minimum = activeMinimum(projection, epoch, index);
    participant.active = true;
    const rejoinBalance = Math.max(participant.previousEffectiveBalance, minimum);
    participant.effectiveBalance = rejoinBalance;
    if (epoch) epoch.balances[participant.id] = rejoinBalance;
    // A return cannot lower an existing minimum. If the group had been
    // empty, the first included member establishes the new floor.
    if (index && !participant.excluded && index.minimum === Infinity) index.minimum = epoch ? rejoinBalance : 0;
  }
  participant.participationHistory.push({ timestamp: event.timestamp, active: nextActive });
}

function prepareDraw(
  projection: FairnessProjection,
  event: FairnessDrawPreparedEvent,
  options: FairnessEventApplyOptions,
  index?: ReplayIndex
) {
  if (!getDraw(projection, event.drawId, index)) {
    const reusePreparedSnapshotArrays = options.reusePreparedSnapshotArrays === true;
    projection.draws.push({
      id: event.drawId,
      epochId: event.epochId,
      status: 'prepared',
      preparedAt: event.timestamp,
      seed: event.seed,
      mapIndex: event.mapIndex,
      mapTitle: event.mapTitle,
      rawParticipantInputs: reusePreparedSnapshotArrays
        ? (event.rawParticipantInputs as string[])
        : [...event.rawParticipantInputs],
      winnerRange: reusePreparedSnapshotArrays
        ? (event.winnerRange as { start: number; end: number })
        : { ...event.winnerRange },
      skillsEnabled: event.skillsEnabled,
      fairnessEnabledAtDraw: event.fairnessEnabledAtDraw,
      policy: reusePreparedSnapshotArrays ? event.policy : { ...event.policy },
      members: reusePreparedSnapshotArrays
        ? (event.members as FairnessMemberSnapshot[])
        : event.members.map((member) => ({ ...member })),
      entries: reusePreparedSnapshotArrays
        ? (event.entries as FairnessDrawEntrySnapshot[])
        : event.entries.map((entry) => ({
            ...entry,
            memberIds: [...entry.memberIds],
            marbleIds: [...entry.marbleIds],
          })),
      winners: [],
    });
    if (index) index.draws.set(event.drawId, projection.draws[projection.draws.length - 1]);
  }
}
function applyFairnessEventToProjection(
  projection: FairnessProjection,
  rawEvent: FairnessEvent | unknown,
  options: FairnessEventApplyOptions = {},
  index?: ReplayIndex
): void {
  const event = normalizeEvent(rawEvent);
  // Discoveries and participation edits maintain the floor incrementally.
  // Invalidate it on score or eligibility changes. Read-only history rows
  // and display-name changes carry no balance information.
  if (
    index &&
    (event.type === 'epochStarted' ||
      event.type === 'participantExclusionChanged' ||
      event.type === 'drawConfirmed' ||
      event.type === 'drawVoided')
  )
    index.minimum = undefined;
  switch (event.type) {
    case 'epochStarted':
      startEpoch(projection, event, index);
      break;
    case 'participantDiscovered':
      discoverParticipant(projection, event, index);
      break;
    case 'participantRenamed': {
      const participant = getParticipant(projection, event.participantId, index);
      if (participant) participant.displayName = event.displayName;
      break;
    }
    case 'participantParticipationChanged':
    case 'participantInactive':
      changeParticipation(projection, event, index);
      break;
    case 'participantExclusionChanged': {
      const participant = getParticipant(projection, event.participantId, index);
      if (participant) participant.excluded = event.excluded;
      break;
    }

    case 'drawPrepared':
      prepareDraw(projection, event, options, index);
      break;
    case 'drawConfirmed':
      applyConfirmedDraw(projection, event, index);
      break;
    case 'drawFailed':
    case 'drawCancelled': {
      const draw = getDraw(projection, event.drawId, index);
      if (draw && draw.status === 'prepared') {
        draw.status = event.type === 'drawFailed' ? 'failed' : 'cancelled';
        draw.failureReason = event.reason;
      }
      break;
    }
    case 'drawVoided':
      applyVoidedDraw(projection, event, index);
      break;
  }
}

export type FairnessEventApplyOptions = Readonly<{
  /** Internal immutable-event path; avoids copying prepared snapshot arrays. */
  reusePreparedSnapshotArrays?: boolean;
}>;

export function applyFairnessEvent(
  projection: FairnessProjection,
  event: FairnessEvent,
  options: FairnessEventApplyOptions = {}
): FairnessProjection {
  applyFairnessEventToProjection(projection, event, options);
  return projection;
}

/** Apply a batch to the owned projection using temporary lookup indexes. */
export function applyFairnessEvents(
  projection: FairnessProjection,
  events: readonly FairnessEvent[],
  options: FairnessEventApplyOptions = {}
): FairnessProjection {
  if (events.length === 0) return projection;
  const index = indexProjection(
    projection,
    events.some((event) => event.type.startsWith('draw'))
  );
  for (const event of events) applyFairnessEventToProjection(projection, event, options, index);
  return projection;
}

/**
 * Keep the indexes alive only for an owned journal. A caller of the public
 * projection API can mutate its result, so standalone batches build fresh
 * indexes and never cache them on the returned object.
 */
export class IndexedFairnessProjection {
  readonly value = emptyProjection();
  private readonly index = indexProjection(this.value, true);
  constructor(
    events: readonly FairnessEvent[] = [],
    private readonly options: FairnessEventApplyOptions = {}
  ) {
    this.apply(events);
  }

  apply(events: readonly FairnessEvent[]): void {
    for (const event of events) applyFairnessEventToProjection(this.value, event, this.options, this.index);
  }

  participant(id: string): FairnessProjectedParticipant | undefined {
    return this.index.participants.get(id);
  }

  draw(id: string): FairnessProjectedDraw | undefined {
    return this.index.draws.get(id);
  }

  hasEpoch(id: string): boolean {
    return this.index.epochs.has(id);
  }
}

export function projectFairnessEvents(
  events: readonly FairnessEvent[],
  options: FairnessEventApplyOptions = {}
): FairnessProjection {
  return new IndexedFairnessProjection(events, options).value;
}

export function getCurrentEpoch(projection: FairnessProjection): FairnessCurrentEpoch | null {
  const epoch = getEpoch(projection, projection.currentEpochId);
  if (!epoch) return null;
  const participantIds = projection.participants
    .filter((participant) => participant.active)
    .map((participant) => participant.id);
  return {
    id: epoch.id,
    startedAt: epoch.startedAt,
    minimumEffectiveBalance: activeMinimum(projection, epoch),
    participantIds,
  };
}
