import type { Seed } from '../utils/random';

export const FAIRNESS_DATA_VERSION = 2 as const;
export const LEGACY_FAIRNESS_DATA_VERSION = 1 as const;
export const FAIRNESS_MAX_NAME_LENGTH = 512;
export const FAIRNESS_MAX_INPUT_LENGTH = 1024;
export const FAIRNESS_MAX_REASON_LENGTH = 2048;
/**
 * Increment when deterministic production simulation semantics relevant to
 * Fairness candidate verification change.
 */
export { CURRENT_SIMULATION_RULESET as FAIRNESS_SIMULATION_RULESET_VERSION } from '../simulationRules';
export const STRICT_BALANCE_POLICY_ID = 'strict-balance-v1' as const;
export const STRICT_BALANCE_POLICY_VERSION = 1 as const;
export type FairnessMode = 'simple' | 'complete';

export type FairnessProfile = Readonly<{
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}>;

export type FairnessPolicyDescriptor = Readonly<{
  id: typeof STRICT_BALANCE_POLICY_ID;
  version: typeof STRICT_BALANCE_POLICY_VERSION;
}>;

export type FairnessMemberSnapshot = Readonly<{
  participantId: string;
  displayName: string;
  active: boolean;
  excluded: boolean;
  /** Whether this roster member was present in the physical draw snapshot. */
  included: boolean;
  effectiveBalance: number;
}>;

export type FairnessDrawEntrySnapshot = Readonly<{
  entryId: string;
  displayName: string;
  rawInput: string;
  memberIds: readonly string[];
  weight: number;
  count: number;
  marbleIds: readonly number[];
}>;

export type FairnessWinnerMemberSnapshot = Readonly<{
  participantId: string;
  displayName: string;
}>;

export type FairnessWinnerSnapshot = Readonly<{
  entryId: string;
  entryDisplayName: string;
  marbleId?: number;
  members: readonly FairnessWinnerMemberSnapshot[];
}>;

type FairnessEventBase = Readonly<{
  version: typeof FAIRNESS_DATA_VERSION;
  eventId: string;
  timestamp: number;
}>;

export type FairnessEpochStartedEvent = FairnessEventBase & Readonly<{ type: 'epochStarted'; epochId: string }>;

export type FairnessParticipantDiscoveredEvent = FairnessEventBase &
  Readonly<{
    type: 'participantDiscovered';
    participantId: string;
    displayName: string;
    active: boolean;
    excluded: boolean;
  }>;

export type FairnessParticipantRenamedEvent = FairnessEventBase &
  Readonly<{
    type: 'participantRenamed';
    participantId: string;
    displayName: string;
    rawInput?: string;
  }>;

export type FairnessParticipantParticipationChangedEvent = FairnessEventBase &
  // Kept under the historical event name for storage compatibility. The
  // field now represents persistent profile-roster activation, not transient
  // presence in the current roulette input.
  Readonly<{ type: 'participantParticipationChanged'; participantId: string; active: boolean }>;

export type FairnessParticipantInactiveEvent = FairnessEventBase &
  Readonly<{ type: 'participantInactive'; participantId: string }>;

export type FairnessParticipantExclusionChangedEvent = FairnessEventBase &
  Readonly<{ type: 'participantExclusionChanged'; participantId: string; excluded: boolean }>;

export type FairnessDrawPreparedEvent = FairnessEventBase &
  Readonly<{
    type: 'drawPrepared';
    drawId: string;
    epochId: string;
    seed: Seed;
    mapIndex: number;
    mapTitle: string;
    rawParticipantInputs: readonly string[];
    winnerRange: Readonly<{ start: number; end: number }>;
    skillsEnabled: boolean;
    fairnessEnabledAtDraw: boolean;
    policy: FairnessPolicyDescriptor;
    members: readonly FairnessMemberSnapshot[];
    entries: readonly FairnessDrawEntrySnapshot[];
  }>;

export type FairnessDrawConfirmedEvent = FairnessEventBase &
  Readonly<{ type: 'drawConfirmed'; drawId: string; winners: readonly FairnessWinnerSnapshot[] }>;

export type FairnessDrawFailedEvent = FairnessEventBase &
  Readonly<{ type: 'drawFailed'; drawId: string; reason: string }>;

export type FairnessDrawCancelledEvent = FairnessEventBase &
  Readonly<{ type: 'drawCancelled'; drawId: string; reason: string }>;

export type FairnessDrawVoidedEvent = FairnessEventBase &
  Readonly<{ type: 'drawVoided'; drawId: string; reason?: string }>;

export type FairnessEvent =
  | FairnessEpochStartedEvent
  | FairnessParticipantDiscoveredEvent
  | FairnessParticipantRenamedEvent
  | FairnessParticipantParticipationChangedEvent
  | FairnessParticipantInactiveEvent
  | FairnessParticipantExclusionChangedEvent
  | FairnessDrawPreparedEvent
  | FairnessDrawConfirmedEvent
  | FairnessDrawFailedEvent
  | FairnessDrawCancelledEvent
  | FairnessDrawVoidedEvent;

export type FairnessDrawStatus = 'prepared' | 'confirmed' | 'failed' | 'cancelled' | 'voided';

export type FairnessProjectedParticipant = {
  id: string;
  displayName: string;
  createdAt: number;
  active: boolean;
  excluded: boolean;
  actualWins: number;
  fairnessCountedWins: number;
  currentEpochWins: number;
  effectiveBalance: number;
  previousEffectiveBalance: number;
  participationHistory: Array<Readonly<{ timestamp: number; active: boolean }>>;
};

export type FairnessEpochProjection = {
  id: string;
  startedAt: number;
  balances: Record<string, number>;
  wins: Record<string, number>;
};

export type FairnessProjectedDraw = {
  id: string;
  epochId: string;
  status: FairnessDrawStatus;
  preparedAt: number;
  confirmedAt?: number;
  voidedAt?: number;
  seed: Seed;
  mapIndex: number;
  mapTitle: string;
  rawParticipantInputs: string[];
  winnerRange: { start: number; end: number };
  skillsEnabled: boolean;
  fairnessEnabledAtDraw: boolean;
  policy: FairnessPolicyDescriptor;
  members: FairnessMemberSnapshot[];
  entries: FairnessDrawEntrySnapshot[];
  winners: FairnessWinnerSnapshot[];
  failureReason?: string;
};

export type FairnessProjection = {
  version: typeof FAIRNESS_DATA_VERSION;
  participants: FairnessProjectedParticipant[];
  epochs: FairnessEpochProjection[];
  draws: FairnessProjectedDraw[];
  currentEpochId: string | null;
};

export type FairnessPublicParticipant = Readonly<{
  id: string;
  displayName: string;
  createdAt: number;
  active: boolean;
  excluded: boolean;
  actualWins: number;
  fairnessCountedWins: number;
  currentEpochWins: number;
  balanceCredit: number;
  effectiveBalance: number;
  participationHistory: readonly Readonly<{ timestamp: number; active: boolean }>[];
}>;

export type FairnessDrawSummary = Readonly<{
  id: string;
  epochId: string;
  status: FairnessDrawStatus;
  seed: Seed;
  mapIndex: number;
  mapTitle: string;
  rawParticipantInputs: readonly string[];
  winnerRange: Readonly<{ start: number; end: number }>;
  skillsEnabled: boolean;
  fairnessEnabledAtDraw: boolean;
  policy: FairnessPolicyDescriptor;
  members: readonly FairnessMemberSnapshot[];
  entries: readonly FairnessDrawEntrySnapshot[];
  winners: readonly FairnessWinnerSnapshot[];
  entryCount: number;
  memberCount: number;
  /** Physical entry count retained under the old public field name. */
  participantCount: number;
  preparedAt: number;
  confirmedAt?: number;
  voidedAt?: number;
  failureReason?: string;
}>;

export type FairnessCurrentEpoch = Readonly<{
  id: string;
  startedAt: number;
  minimumEffectiveBalance: number;
  participantIds: readonly string[];
}>;

export type FairnessStateReadOptions = Readonly<{
  /** Defer copies of large, immutable rosters until a history row needs them. */
  deferDrawDetails?: boolean;
}>;

export type FairnessState = Readonly<{
  available: boolean;
  enabled: boolean;
  mode: FairnessMode;
  activeProfileId: string;
  profiles: readonly FairnessProfile[];
  participants: readonly FairnessPublicParticipant[];
  recentDraws: readonly FairnessDrawSummary[];
  currentEpoch: FairnessCurrentEpoch | null;
  policy: FairnessPolicyDescriptor;
  error: string | null;
}>;

export type FairnessExport = Readonly<{
  version: typeof FAIRNESS_DATA_VERSION;
  mode: FairnessMode;
  profile?: Readonly<{ name: string; createdAt?: number; updatedAt?: number }>;
  events: readonly FairnessEvent[];
}>;
