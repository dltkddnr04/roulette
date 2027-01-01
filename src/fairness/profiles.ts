import type { FairnessMode, FairnessProfile } from '../fairness';

export function isFairnessMode(value: unknown): value is FairnessMode {
  return value === 'simple' || value === 'complete';
}

export function normalizeProfileName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 256) throw new Error('Fairness profile name is invalid');
  return name;
}

export function profileNameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export function hasProfileName(profiles: readonly FairnessProfile[], name: string, exceptId?: string): boolean {
  const key = profileNameKey(name);
  return profiles.some((profile) => profile.id !== exceptId && profileNameKey(profile.name) === key);
}

export function uniqueImportedProfileName(profiles: readonly FairnessProfile[], requestedName: string): string {
  const normalized = normalizeProfileName(requestedName);
  if (!hasProfileName(profiles, normalized)) return normalized;
  for (let suffix = 2; suffix < 10000; suffix += 1) {
    const suffixText = ` (${suffix})`;
    const base = normalized.slice(0, 256 - suffixText.length).trim();
    const candidate = `${base}${suffixText}`;
    if (!hasProfileName(profiles, candidate)) return candidate;
  }
  throw new Error('Fairness profile name is already in use');
}
