import type { ReplayDescriptor } from '../../sharedRoomProtocol';
import { isSimulationRuleset } from '../../simulationRules';
import { parseName } from '../../utils/utils';
import {
  SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH,
  SHARED_ROOM_MAX_PARTICIPANTS,
  SHARED_ROOM_REPLAY_VERSION,
} from './constants';
import { isBoundedString, isRecord, isSafeInteger } from './guards';

/** Validate and copy a replay so no caller-owned nested object is retained. */
export function validateRoomReplay(value: unknown): ReplayDescriptor | null {
  if (!isRecord(value) || value.version !== SHARED_ROOM_REPLAY_VERSION) return null;
  if (value.rulesetVersion !== undefined && !isSimulationRuleset(value.rulesetVersion)) return null;

  const seed = value.seed;
  if (
    !(
      (typeof seed === 'number' && Number.isFinite(seed)) ||
      (typeof seed === 'string' && isBoundedString(seed, 256, true))
    )
  ) {
    return null;
  }

  if (!isSafeInteger(value.mapIndex) || value.mapIndex < 0) return null;
  if (!Array.isArray(value.participants) || value.participants.length === 0) return null;
  if (value.participants.length > SHARED_ROOM_MAX_PARTICIPANTS) return null;

  let totalCount = 0;
  const participants: string[] = [];
  for (const participant of value.participants) {
    if (!isBoundedString(participant, SHARED_ROOM_MAX_PARTICIPANT_STRING_LENGTH)) return null;
    const parsed = parseName(participant);
    if (!parsed) return null;
    totalCount += parsed.count;
    if (!Number.isSafeInteger(totalCount) || totalCount > SHARED_ROOM_MAX_PARTICIPANTS) return null;
    participants.push(participant);
  }
  if (totalCount <= 0) return null;

  if (!isRecord(value.winnerRange)) return null;
  const { start, end } = value.winnerRange;
  if (!isSafeInteger(start) || !isSafeInteger(end) || start < 0 || end < start || end >= SHARED_ROOM_MAX_PARTICIPANTS) {
    return null;
  }
  if (typeof value.skillsEnabled !== 'boolean') return null;

  return {
    version: SHARED_ROOM_REPLAY_VERSION,
    ...(value.rulesetVersion !== undefined && { rulesetVersion: value.rulesetVersion }),
    seed,
    mapIndex: value.mapIndex,
    participants,
    winnerRange: { start, end },
    skillsEnabled: value.skillsEnabled,
  };
}
