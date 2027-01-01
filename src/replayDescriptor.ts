import type { SimulationRuleset } from './simulationRules';

/** The shared replay shape. Local and network boundaries apply their own limits. */
export type ReplayDescriptor = Readonly<{
  version: 1;
  /** Absent on replays recorded with the original physics. */
  rulesetVersion?: SimulationRuleset;
  seed: number | string;
  mapIndex: number;
  participants: readonly string[];
  winnerRange: Readonly<{ start: number; end: number }>;
  skillsEnabled: boolean;
}>;

export function isReplaySeed(value: unknown): value is ReplayDescriptor['seed'] {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

/** The local boundary clips large ranges at use time. The wire boundary adds its own cap. */
export function isReplayWinnerRange(value: { start: unknown; end: unknown }): value is { start: number; end: number } {
  const { start, end } = value;
  return (
    typeof start === 'number' &&
    Number.isSafeInteger(start) &&
    typeof end === 'number' &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end >= start
  );
}
