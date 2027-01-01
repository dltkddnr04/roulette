import {
  evaluateStrictBalanceEntries,
  FAIRNESS_SIMULATION_RULESET_VERSION,
  type FairnessProjection,
  STRICT_BALANCE_POLICY_ID,
  STRICT_BALANCE_POLICY_VERSION,
  searchBudget,
} from '../fairness';
import { DEFAULT_FAIRNESS_PROFILE_ID } from '../fairnessStore';
import type { MarbleParticipant } from '../raceSimulation';
import { getSimulationParticipantSetup, MAX_MARBLES } from '../utils/participants';
import type { Seed } from '../utils/random';
import type { FairnessStartRequest } from './contracts';
import { type SyncedEntry, sameStrings } from './roster';

export type FairnessSearchContext = Readonly<{
  request: FairnessStartRequest;
  syncedInputs: readonly SyncedEntry[];
  participants: readonly MarbleParticipant[];
  totalCount: number;
  eligibleEntryIds: readonly string[];
  budget: number;
  key: string;
  /** Legacy unscoped key accepted only for the migrated default profile. */
  acceptLegacyKey: boolean;
  planId: string;
  generation: number;
  mustSearch: boolean;
}>;

export function sameSearchRequest(left: FairnessStartRequest, right: FairnessStartRequest): boolean {
  return (
    left.stage === right.stage &&
    left.mapIndex === right.mapIndex &&
    sameStrings(left.participantInputs, right.participantInputs) &&
    left.winnerRange.start === right.winnerRange.start &&
    left.winnerRange.end === right.winnerRange.end &&
    left.skillsEnabled === right.skillsEnabled
  );
}

export function getRequestedRoundSeed(request: FairnessStartRequest): Seed {
  return request.nextRoundSeed ?? request.currentSeed;
}

export function snapshotRequest(request: FairnessStartRequest): FairnessStartRequest {
  // The maps are shared, immutable stage definitions. The UI owns its mutable
  // input and rank controls and may change them while IndexedDB is pending.
  return { ...request, participantInputs: [...request.participantInputs], winnerRange: { ...request.winnerRange } };
}

const defaultProfilePrefix = `{"profileId":"${DEFAULT_FAIRNESS_PROFILE_ID}",`;
export function matchesSearchKey(context: FairnessSearchContext, stored: string): boolean {
  if (context.key === stored) return true;
  if (!context.acceptLegacyKey || !stored.startsWith('{"mapIndex":')) return false;
  // The legacy encoding has exactly the same suffix. Do not build or
  // retain a second serialization for every ordinary search.
  return (
    stored.length === context.key.length - defaultProfilePrefix.length + 1 && context.key.endsWith(stored.slice(1))
  );
}

// This exact shape and property order are a persisted compatibility contract.
function createFairnessSearchKey(
  request: FairnessStartRequest,
  profileId: string,
  participants: readonly MarbleParticipant[],
  syncedInputs: readonly SyncedEntry[],
  projection: FairnessProjection,
  eligibleEntryIds: readonly string[],
  budget: number,
  headlessStepLimit: number
): string {
  return JSON.stringify({
    profileId,
    mapIndex: request.mapIndex,
    stage: request.stage,
    participantInputs: request.participantInputs,
    participants,
    winnerRange: request.winnerRange,
    skillsEnabled: request.skillsEnabled,
    epochId: projection.currentEpochId,
    members: projection.participants.map((participant) => ({
      id: participant.id,
      displayName: participant.displayName,
      active: participant.active,
      excluded: participant.excluded,
      effectiveBalance: participant.effectiveBalance,
      previousEffectiveBalance: participant.previousEffectiveBalance,
    })),
    entries: syncedInputs,
    eligibleEntryIds,
    policy: {
      id: STRICT_BALANCE_POLICY_ID,
      version: STRICT_BALANCE_POLICY_VERSION,
    },
    simulationRulesetVersion: FAIRNESS_SIMULATION_RULESET_VERSION,
    budget,
    headlessStepLimit,
  });
}

// Generations are local to a coordinator. A worker pool can serve several
// coordinators in one realm, so its registration handles must be distinct.
// This transient number never enters the seed stream, durable key or history.
let nextWorkerPlan = 0;

export function buildSearchContext(
  request: FairnessStartRequest,
  syncedInputs: readonly SyncedEntry[],
  projection: FairnessProjection,
  profileId: string,
  headlessStepLimit: number,
  generation: number
): FairnessSearchContext {
  const setup = getSimulationParticipantSetup(request.participantInputs);
  if (!setup || setup.totalCount <= 0 || setup.totalCount > MAX_MARBLES) {
    throw new Error(`Fairness participant count must be between 1 and ${MAX_MARBLES}`);
  }
  if (request.winnerRange.start !== request.winnerRange.end) {
    throw new Error('Cumulative fairness supports one winning rank at a time');
  }

  const rank = request.winnerRange.end;
  if (!Number.isSafeInteger(rank) || rank < 0 || rank >= setup.totalCount)
    throw new Error('Fairness winning rank is out of range');
  const members = new Map(projection.participants.map((participant) => [participant.id, participant]));
  const evaluation = evaluateStrictBalanceEntries(
    syncedInputs.map((entry) => ({
      id: entry.entryId,
      members: entry.memberIds.map((id) => {
        const participant = members.get(id);
        if (!participant) throw new Error('Fairness participant mapping is unavailable');
        return participant;
      }),
    }))
  );
  const { eligibleEntryIds } = evaluation;
  if (!eligibleEntryIds.length) throw new Error('Fairness has no eligible draw entries');
  const budget = searchBudget(setup.totalCount, syncedInputs.length, eligibleEntryIds.length);
  const key = createFairnessSearchKey(
    request,
    profileId,
    setup.participants,
    syncedInputs,
    projection,
    eligibleEntryIds,
    budget,
    headlessStepLimit
  );
  return {
    request,
    syncedInputs,
    participants: setup.participants,
    totalCount: setup.totalCount,
    eligibleEntryIds,
    budget,
    key,
    acceptLegacyKey: profileId === DEFAULT_FAIRNESS_PROFILE_ID,
    planId: `fairness-plan-${++nextWorkerPlan}`,
    generation,
    // A wholly inactive entry can still have physical marbles on the track.
    // Skip the search only if *every* possible outcome is eligible.
    mustSearch: eligibleEntryIds.length !== syncedInputs.length,
  };
}
