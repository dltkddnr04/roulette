/** Shared, data-only registry. Provider adapters run only on the server. */
export const platforms = {
  twitch: {
    label: 'Twitch',
    badgeColor: '#9146ff',
    chat: true,
    donation: true,
    unit: 'Bits',
    wonPerUnit: 10,
    auth: 'oauth',
    publicClient: true,
  },
  chzzk: {
    label: 'CHZZK',
    badgeColor: '#00ffa3',
    chat: true,
    donation: true,
    unit: 'Cheese',
    wonPerUnit: 1,
    auth: 'oauth',
    publicClient: false,
  },
  toonation: {
    label: 'Toonation',
    badgeColor: '#519cff',
    chat: false,
    donation: true,
    unit: 'Cash',
    wonPerUnit: 1,
    auth: 'overlay',
  },
} as const;

export type Platform = keyof typeof platforms;
export const platformIds = Object.keys(platforms) as Platform[];

export type DonationUnit = (typeof platforms)[Platform]['unit'];
export const donationUnits = platformIds.filter(
  (id, index) =>
    platforms[id].donation && platformIds.findIndex((other) => platforms[other].unit === platforms[id].unit) === index
);

export function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && platformIds.some((id) => id === value);
}

export const MAX_ENTRY_BATCH = 64;
