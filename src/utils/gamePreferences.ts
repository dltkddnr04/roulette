import type { EditedRange, WinnerType } from '../components/settings/WinnerSettings';
import { MAX_MARBLES } from './participants';
import { readLocalStorage, writeLocalStorage } from './storage';

export const GAME_PREFERENCES_KEY = 'mbr_game_preferences_v1';

export type WinnerPreferences = {
  type: WinnerType;
  rank: number;
  start: number;
  end: number;
};

export type GamePreferences = {
  winner: WinnerPreferences;
  mapTitle: string | null;
  autoRecording: boolean;
  skills: boolean;
  theme: 'dark' | 'light';
  showPhotos: boolean;
  notifications: boolean;
};

const defaults: GamePreferences = {
  winner: { type: 'first', rank: 1, start: 1, end: 3 },
  mapTitle: null,
  autoRecording: false,
  skills: true,
  theme: 'dark',
  showPhotos: true,
  notifications: true,
};

function validRank(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_MARBLES;
}

function isWinnerType(value: unknown): value is WinnerType {
  return value === 'first' || value === 'last' || value === 'multi' || value === 'custom';
}

function normalizeRank(value: string): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, MAX_MARBLES) : 1;
}

/** Keep the requested ranks independently of the current roster size. */
export function normalizeWinnerPreferences(
  type: WinnerType,
  rank: string,
  start: string,
  end: string,
  edited?: EditedRange
): WinnerPreferences {
  let first = normalizeRank(start);
  let last = normalizeRank(end);
  if (last < first) {
    if (edited === 'end') first = last;
    else last = first;
  }
  return { type, rank: normalizeRank(rank), start: first, end: last };
}

export function parseGamePreferences(raw: string | null): GamePreferences {
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return structuredDefaults();
    value = parsed as Record<string, unknown>;
  } catch {
    return structuredDefaults();
  }
  const winner =
    value.winner && typeof value.winner === 'object' && !Array.isArray(value.winner)
      ? (value.winner as Record<string, unknown>)
      : {};
  const start = validRank(winner.start) ? winner.start : defaults.winner.start;
  const end = validRank(winner.end) ? winner.end : defaults.winner.end;
  return {
    winner: {
      type: isWinnerType(winner.type) ? winner.type : defaults.winner.type,
      rank: validRank(winner.rank) ? winner.rank : defaults.winner.rank,
      start,
      end: Math.max(start, end),
    },
    mapTitle: typeof value.mapTitle === 'string' && value.mapTitle.length <= 200 ? value.mapTitle : null,
    autoRecording: typeof value.autoRecording === 'boolean' ? value.autoRecording : defaults.autoRecording,
    skills: typeof value.skills === 'boolean' ? value.skills : defaults.skills,
    theme: value.theme === 'light' || value.theme === 'dark' ? value.theme : defaults.theme,
    showPhotos: typeof value.showPhotos === 'boolean' ? value.showPhotos : defaults.showPhotos,
    notifications: typeof value.notifications === 'boolean' ? value.notifications : defaults.notifications,
  };
}

function structuredDefaults(): GamePreferences {
  return { ...defaults, winner: { ...defaults.winner } };
}

export function readGamePreferences(): GamePreferences {
  return parseGamePreferences(readLocalStorage(GAME_PREFERENCES_KEY));
}

export function writeGamePreferences(preferences: GamePreferences): boolean {
  return writeLocalStorage(GAME_PREFERENCES_KEY, JSON.stringify(preferences));
}

export function preferredMapIndex(title: string | null, maps: readonly { index: number; title: string }[]): number {
  return maps.find((map) => map.title === title)?.index ?? maps[0]?.index ?? 0;
}
