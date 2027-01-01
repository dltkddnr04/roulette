import type {
  FairnessDrawEntrySnapshot,
  FairnessDrawSummary,
  FairnessMemberSnapshot,
  FairnessMode,
  FairnessProfile,
  FairnessProjectedDraw,
  FairnessProjection,
  FairnessState,
  FairnessStateReadOptions,
} from './model';
import { getPolicyDescriptor } from './policy';
import { copyWinnerSnapshots, getCurrentEpoch } from './projection';

function summarizeDraw(draw: FairnessProjectedDraw, deferDetails = false): FairnessDrawSummary {
  // Only the prepared roster is immutable. Status, timestamps and outcomes
  // must be captured now even if this row is opened after another draw.
  const { rawParticipantInputs, members, entries } = draw;
  const summary = {
    id: draw.id,
    epochId: draw.epochId,
    status: draw.status,
    seed: draw.seed,
    mapIndex: draw.mapIndex,
    mapTitle: draw.mapTitle,
    winnerRange: { ...draw.winnerRange },
    skillsEnabled: draw.skillsEnabled,
    fairnessEnabledAtDraw: draw.fairnessEnabledAtDraw,
    policy: { ...draw.policy },
    winners: copyWinnerSnapshots(draw.winners),
    entryCount: entries.length,
    memberCount: members.length,
    participantCount: entries.length,
    preparedAt: draw.preparedAt,
    confirmedAt: draw.confirmedAt,
    voidedAt: draw.voidedAt,
    failureReason: draw.failureReason,
  };
  const copyMembers = () => members.map((member) => ({ ...member }));
  const copyEntries = () =>
    entries.map((entry) => ({
      ...entry,
      memberIds: [...entry.memberIds],
      marbleIds: [...entry.marbleIds],
    }));
  if (!deferDetails) {
    return {
      ...summary,
      rawParticipantInputs: rawParticipantInputs.slice(),
      members: copyMembers(),
      entries: copyEntries(),
    };
  }
  let inputsCopy: string[] | undefined;
  let membersCopy: FairnessMemberSnapshot[] | undefined;
  let entriesCopy: FairnessDrawEntrySnapshot[] | undefined;
  return {
    ...summary,
    get rawParticipantInputs() {
      return (inputsCopy ??= rawParticipantInputs.slice());
    },
    get members() {
      return (membersCopy ??= copyMembers());
    },
    get entries() {
      return (entriesCopy ??= copyEntries());
    },
  };
}

export function createFairnessState(
  projection: FairnessProjection,
  options: FairnessStateReadOptions &
    Readonly<{
      available: boolean;
      enabled: boolean;
      mode: FairnessMode;
      activeProfileId: string;
      profiles: readonly FairnessProfile[];
      error?: string | null;
    }>
): FairnessState {
  const draws =
    options.mode === 'complete' ? projection.draws.slice().reverse() : projection.draws.slice(-20).reverse();
  return {
    available: options.available,
    enabled: options.enabled,
    mode: options.mode,
    activeProfileId: options.activeProfileId,
    profiles: options.profiles.map((profile) => ({ ...profile })),
    participants: projection.participants.map((participant) => ({
      id: participant.id,
      displayName: participant.displayName,
      createdAt: participant.createdAt,
      active: participant.active,
      excluded: participant.excluded,
      actualWins: participant.actualWins,
      fairnessCountedWins: participant.fairnessCountedWins,
      currentEpochWins: participant.currentEpochWins,
      balanceCredit: Math.max(0, participant.effectiveBalance - participant.currentEpochWins),
      effectiveBalance: participant.effectiveBalance,
      participationHistory: participant.participationHistory.map((change) => ({ ...change })),
    })),
    recentDraws: draws.map((draw) => summarizeDraw(draw, options.deferDrawDetails)),
    currentEpoch: getCurrentEpoch(projection),
    policy: getPolicyDescriptor(),
    error: options.error ?? null,
  };
}
