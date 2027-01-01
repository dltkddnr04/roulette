/** Shared, data-only registry. Provider adapters run only on the server. */
export const platforms = {
  twitch: { label: 'Twitch', chat: true, donation: true, unit: 'Bits', step: 100, auth: 'oauth', publicClient: true },
  chzzk: { label: 'CHZZK', chat: true, donation: true, unit: 'KRW', step: 1000, auth: 'oauth', publicClient: false },
  toonation: { label: 'Toonation', chat: false, donation: true, unit: 'Cash', step: 1000, auth: 'overlay' },
} as const;

export type Platform = keyof typeof platforms;
export const platformIds = Object.keys(platforms) as Platform[];

export function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && platformIds.some((id) => id === value);
}

export const MAX_ENTRY_BATCH = 64;
