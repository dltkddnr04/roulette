export type EntryRules = Readonly<{
  chat: boolean;
  donation: boolean;
  includeVideo?: boolean;
  includeAdBalloon?: boolean;
  multiply: boolean;
  step: number;
  /** When present, step is KRW per marble. Older hosts send native units per marble. */
  wonPerUnit?: number;
  cap: number;
}>;

export const DEFAULT_COMMANDS = '!참가, !참여, !join';

export function parseCommands(input: string): string[] {
  return input
    .split(',')
    .map((command) => command.trim().toLowerCase())
    .filter((command) => command.length > 0 && command.length <= 40);
}

export function validWonRate(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && value <= 1_000_000 && Math.round(value * 100) / 100 === value;
}
