import { canvasHeight, canvasWidth, initialZoom } from '../data/constants';
import { stages } from '../data/maps';
import type { FairnessStartRequest } from '../fairness/contracts';
import type { RoundSession } from '../roundSession';
import type { MarbleSpawnLayout } from '../utils/marbleSpawn';
import type { Seed } from '../utils/random';

/** Preview, precompute and start must agree on a physical race. An ordinary
 * draw records the running seed and must never reserve another one. */
export function roundRequest(
  session: RoundSession,
  allowPersistedReservationSeed?: boolean
): FairnessStartRequest | null {
  const stage = session.currentStage;
  if (!stage) return null;
  const request = {
    stage,
    mapIndex: stages.indexOf(stage),
    participantInputs: session.getParticipantInputs(),
    winnerRange: session.getWinnerRange(),
    skillsEnabled: session.getSkillsEnabled(),
    currentSeed: session.getSeed(),
  };
  return allowPersistedReservationSeed === undefined
    ? request
    : { ...request, nextRoundSeed: session.getNextRoundSeed(), allowPersistedReservationSeed };
}

/** Prepare the claimed seed exactly once. Adopting a standby world and
 * rebuilding from scratch both install an explicit seed in the simulation. */
export function installRound(
  session: RoundSession,
  seed: Seed,
  standby: MarbleSpawnLayout | null,
  restoreRandom: boolean
): MarbleSpawnLayout {
  try {
    if (standby) return standby;
    session.setSeed(seed);
    const rebuilt = session.rebuildAuthoritativeRoundForCurrentParticipants();
    if (!rebuilt) throw new Error('Fairness could not rebuild the round');
    return rebuilt;
  } finally {
    if (restoreRandom) session.setRandomSeedMode();
  }
}

export function spawnZoom(layout: MarbleSpawnLayout): number {
  const margin = 3;
  const viewW = canvasWidth / initialZoom;
  const viewH = canvasHeight / initialZoom;
  return Math.max(1.5, Math.min(viewW / (layout.width + margin * 2), viewH / (layout.height + margin * 2), 3));
}
