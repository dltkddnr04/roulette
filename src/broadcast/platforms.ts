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
  soop: {
    label: 'SOOP',
    badgeColor: '#1673e6',
    chat: true,
    donation: true,
    unit: 'Star Balloon',
    wonPerUnit: 100,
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

// The settings order is independent of the API and connection order.
const firstPlatform: Platform = 'chzzk';
export const displayPlatforms: Platform[] = [firstPlatform, ...platformIds.filter((id) => id !== firstPlatform)];

export type DonationUnit = (typeof platforms)[Platform]['unit'];
export const donationUnits = displayPlatforms.filter(
  (id, index) =>
    platforms[id].donation &&
    displayPlatforms.findIndex((other) => platforms[other].unit === platforms[id].unit) === index
);

export function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && platformIds.some((id) => id === value);
}

export const MAX_ENTRY_BATCH = 64;
export const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
