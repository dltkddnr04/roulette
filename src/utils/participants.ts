import { type ParsedName, parseName } from './utils';

export const MAX_MARBLES = 1000;

export type SimulationParticipant = {
  name: string;
  weight: number;
  count: number;
};

export type SimulationParticipantSetup = {
  participants: SimulationParticipant[];
  totalCount: number;
};

export function getParticipantNames(value: string): string[] {
  return value
    .trim()
    .split(/[,\r\n]/g)
    .map((name) => name.trim())
    .filter(Boolean);
}

export function participantInputError(names: readonly string[]): string | null {
  let total = 0;
  for (const name of names) {
    const parsed = parseName(name);
    if (!parsed) return 'Invalid name or modifier. Try Alice/2*3.';
    total += parsed.count;
    if (total > MAX_MARBLES) return 'Up to 1,000 marbles are allowed.';
  }
  return null;
}

export function normalizeParticipantNames(names: string[]): string[] {
  const counts = new Map<string, number>();

  names.forEach((source) => {
    const parsed: ParsedName | null = parseName(source);
    if (!parsed) return;

    const key = parsed.weight > 1 ? `${parsed.name}/${parsed.weight}` : parsed.name;
    counts.set(key, (counts.get(key) ?? 0) + parsed.count);
  });

  return [...counts].map(([name, count]) => (count > 1 ? `${name}*${count}` : name));
}

/**
 * Keeps the exact parsing and weight normalization used by the rendered
 * RoundSession available to the fairness control plane.
 */
export function getSimulationParticipantSetup(names: readonly string[]): SimulationParticipantSetup | null {
  let maxWeight = -Infinity;
  let minWeight = Infinity;
  const participants: SimulationParticipant[] = [];
  let totalCount = 0;
  for (const source of names) {
    const parsed = parseName(source);
    if (!parsed) return null;
    totalCount += parsed.count;
    if (totalCount > MAX_MARBLES) return null;
    maxWeight = Math.max(maxWeight, parsed.weight);
    minWeight = Math.min(minWeight, parsed.weight);
    participants.push(parsed);
  }
  if (totalCount === 0) return null;

  const gap = maxWeight - minWeight;
  for (const participant of participants) {
    participant.weight = 0.1 + (gap ? (participant.weight - minWeight) / gap : 0);
  }
  return { participants, totalCount };
}
