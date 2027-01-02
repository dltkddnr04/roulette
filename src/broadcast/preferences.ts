import { readLocalStorage, writeLocalStorage } from '../utils/storage';
import { type DonationUnit, platformIds, platforms } from './platforms';
import { DEFAULT_COMMANDS, type EntryRules, validWonRate } from './rules';

const KEY = 'mbr_broadcast_rules_v1';

export type BroadcastPreferences = Omit<EntryRules, 'wonPerUnit'> & {
  commands: string;
  rates: Record<DonationUnit, number>;
};

function positive(value: unknown, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max ? value : fallback;
}

function normalize(input: Partial<BroadcastPreferences>): BroadcastPreferences {
  const rates = {} as BroadcastPreferences['rates'];
  for (const source of platformIds) {
    const { unit, wonPerUnit } = platforms[source];
    const rate = input.rates?.[unit];
    rates[unit] = validWonRate(rate) ? rate : wonPerUnit;
  }
  const commands = input.commands;
  return {
    chat: input.chat !== false,
    donation: input.donation !== false,
    includeVideo: input.includeVideo === true,
    includeAdBalloon: input.includeAdBalloon === true,
    multiply: input.multiply === true,
    step: positive(input.step, 1_000_000_000, 1000),
    cap: positive(input.cap, 1000, 100),
    commands:
      typeof commands === 'string' && commands.length <= 120 && !/\p{Cc}/u.test(commands) ? commands : DEFAULT_COMMANDS,
    rates,
  };
}

export function readBroadcastPreferences(): BroadcastPreferences {
  try {
    return normalize(JSON.parse(readLocalStorage(KEY) ?? '{}') ?? {});
  } catch {
    return normalize({});
  }
}

// Only the user's rules belong here. A connection, a URL or a grant must never
// be copied from live state into the browser's storage.
export function saveBroadcastPreferences(input: BroadcastPreferences): BroadcastPreferences {
  const rules = normalize(input);
  writeLocalStorage(
    KEY,
    JSON.stringify({ ...rules, commands: rules.commands === DEFAULT_COMMANDS ? undefined : rules.commands })
  );
  return rules;
}
