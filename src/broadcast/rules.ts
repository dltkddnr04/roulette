export type EntryRules = Readonly<{
  chat: boolean;
  donation: boolean;
  multiply: boolean;
  step: number;
  cap: number;
}>;

export const DEFAULT_COMMANDS = '!참가, !join, /join';

export function parseCommands(input: string): string[] {
  return input
    .split(',')
    .map((command) => command.trim().toLowerCase())
    .filter((command) => command.length > 0 && command.length <= 40);
}
