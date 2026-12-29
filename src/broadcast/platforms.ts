/** Shared, data-only registry. Provider code is loaded only on a host's request. */
export const platforms = {
  twitch: { label: 'Twitch', chat: true, unit: 'Bits', step: 100, auth: 'oauth', publicClient: true },
  chzzk: { label: 'CHZZK', chat: true, unit: 'KRW', step: 1000, auth: 'oauth', publicClient: false },
  soop: { label: 'SOOP (AfreecaTV)', chat: true, unit: 'Star Balloons', step: 10, auth: 'oauth', publicClient: false },
  toonation: { label: 'Toonation', chat: false, unit: 'Cash', step: 1000, auth: 'overlay' },
} as const;

export type Platform = keyof typeof platforms;
export const platformIds = Object.keys(platforms) as Platform[];

export function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && platformIds.some((id) => id === value);
}

/** The room never receives credentials, raw account IDs, chat text or donation amounts. */
export type BroadcastEntry = Readonly<{
  source: Platform;
  identity: string;
  eventId: string;
  displayName: string;
  kind: 'chat' | 'donation';
  count: number;
  cap: number;
}>;

export const MAX_ENTRY_BATCH = 64;

export function isRoomDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}
