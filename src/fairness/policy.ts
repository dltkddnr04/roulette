import { type FairnessPolicyDescriptor, STRICT_BALANCE_POLICY_ID, STRICT_BALANCE_POLICY_VERSION } from './model';

const FAIRNESS_SEARCH_SUCCESS_TARGET = 0.95;
const MAX_FAIRNESS_SEARCH_ATTEMPTS = 3072;

export type FairnessPolicyInput = Readonly<{
  id: string;
  active: boolean;
  excluded: boolean;
  effectiveBalance: number;
}>;

export type FairnessEntryPolicyInput = Readonly<{
  id: string;
  members: readonly FairnessPolicyInput[];
}>;

export type StrictBalanceEvaluation = Readonly<{
  minimumEffectiveBalance: number;
  eligibleIds: readonly string[];
  activeIncludedIds: readonly string[];
  activeExcludedIds: readonly string[];
}>;

export type StrictBalanceEntryEvaluation = Readonly<{
  eligibleEntryIds: readonly string[];
  activeEntryIds: readonly string[];
  ineligibleEntryIds: readonly string[];
}>;

const policyDescriptor: FairnessPolicyDescriptor = {
  id: STRICT_BALANCE_POLICY_ID,
  version: STRICT_BALANCE_POLICY_VERSION,
};

export function getPolicyDescriptor(): FairnessPolicyDescriptor {
  return { ...policyDescriptor };
}

export class StrictBalancePolicy {
  readonly id = STRICT_BALANCE_POLICY_ID;
  readonly version = STRICT_BALANCE_POLICY_VERSION;

  evaluate(participants: readonly FairnessPolicyInput[]): StrictBalanceEvaluation {
    return evaluateStrictBalance(participants);
  }

  evaluateEntries(entries: readonly FairnessEntryPolicyInput[]): StrictBalanceEntryEvaluation {
    return evaluateStrictBalanceEntries(entries);
  }
}

export const strictBalancePolicy = new StrictBalancePolicy();

export function evaluateStrictBalance(participants: readonly FairnessPolicyInput[]): StrictBalanceEvaluation {
  const activeIncludedIds: string[] = [];
  const activeExcludedIds: string[] = [];
  const eligibleIds: string[] = [];
  let minimum = Infinity;
  for (const participant of participants) {
    if (!participant.active) continue;
    if (participant.excluded) {
      activeExcludedIds.push(participant.id);
      continue;
    }
    activeIncludedIds.push(participant.id);
    if (participant.effectiveBalance < minimum) {
      minimum = participant.effectiveBalance;
      eligibleIds.length = 0;
    }
    if (participant.effectiveBalance === minimum) eligibleIds.push(participant.id);
  }
  return {
    minimumEffectiveBalance: minimum === Infinity ? 0 : minimum,
    eligibleIds,
    activeIncludedIds,
    activeExcludedIds,
  };
}

type Average = { whole: number; remainder: number; count: number };

// Ordinarily only the sum is needed. An extremely large history can have
// individually safe integer balances whose sum is no longer representable.
// Divide each term before adding and carry remainders in that rare case.
function largeAverage(members: readonly FairnessPolicyInput[], count: number): Average {
  let whole = 0;
  let remainder = 0;
  for (const member of members) {
    if (!member.active || member.excluded) continue;
    whole += Math.floor(member.effectiveBalance / count);
    remainder += member.effectiveBalance % count;
    if (remainder >= count) {
      whole++;
      remainder -= count;
    }
  }
  return { whole, remainder, count };
}

function compareAverages(left: Average, right: Average): number {
  if (left.whole !== right.whole) return left.whole - right.whole;
  // Remainders are smaller than the respective team sizes. Even the
  // largest valid roster is well below sqrt(Number.MAX_SAFE_INTEGER).
  return left.remainder * right.count - right.remainder * left.count;
}

export function evaluateStrictBalanceEntries(
  entries: readonly FairnessEntryPolicyInput[]
): StrictBalanceEntryEvaluation {
  const activeEntryIds: string[] = [];
  const ineligibleEntryIds: string[] = [];
  const eligibleEntryIds: string[] = [];
  let minimum: Average | undefined;
  for (const { id, members } of entries) {
    let active = false;
    let sum = 0;
    let count = 0;
    for (const member of members) {
      if (!member.active) continue;
      active = true;
      if (member.excluded) continue;
      sum += member.effectiveBalance;
      count++;
    }
    if (!active) continue;
    activeEntryIds.push(id);
    if (!count) {
      ineligibleEntryIds.push(id);
      continue;
    }
    const balance = Number.isSafeInteger(sum)
      ? { whole: Math.floor(sum / count), remainder: sum % count, count }
      : largeAverage(members, count);
    const order = minimum ? compareAverages(balance, minimum) : -1;
    if (order < 0) {
      minimum = balance;
      eligibleEntryIds.length = 0;
    }
    if (order <= 0) eligibleEntryIds.push(id);
  }
  return { eligibleEntryIds, activeEntryIds, ineligibleEntryIds };
}

export function canUseStrictBalanceFastPath(evaluation: StrictBalanceEvaluation): boolean {
  return (
    evaluation.activeIncludedIds.length > 0 &&
    evaluation.activeExcludedIds.length === 0 &&
    evaluation.eligibleIds.length === evaluation.activeIncludedIds.length
  );
}

export function canUseStrictBalanceEntryFastPath(evaluation: StrictBalanceEntryEvaluation): boolean {
  return (
    evaluation.activeEntryIds.length > 0 &&
    evaluation.ineligibleEntryIds.length === 0 &&
    evaluation.eligibleEntryIds.length === evaluation.activeEntryIds.length
  );
}

/** Finite candidate count for the strict policy. Keep this formula stable. */
export function searchBudget(totalMarbles: number, participantCount: number, eligibleCount: number): number {
  if (
    !Number.isSafeInteger(totalMarbles) ||
    !Number.isSafeInteger(participantCount) ||
    !Number.isSafeInteger(eligibleCount) ||
    totalMarbles <= 0 ||
    participantCount <= 0 ||
    eligibleCount <= 0 ||
    eligibleCount > participantCount
  ) {
    return 0;
  }
  const participantProbability = eligibleCount / participantCount;
  const marbleProbability = eligibleCount / totalMarbles;
  const conservativeProbability = Math.min(participantProbability, marbleProbability);
  const targetAttempts = Math.ceil(Math.log(1 - FAIRNESS_SEARCH_SUCCESS_TARGET) / Math.log1p(-conservativeProbability));
  return Math.min(MAX_FAIRNESS_SEARCH_ATTEMPTS, Math.max(32, targetAttempts));
}
