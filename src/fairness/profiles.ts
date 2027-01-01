import { readSessionStorage, writeSessionStorage } from '../utils/storage';
import { createBaseEvent } from './events';
import type { FairnessEvent, FairnessExport, FairnessMode, FairnessProfile } from './model';
import { projectFairnessEvents } from './projection';
import { DEFAULT_FAIRNESS_PROFILE_ID, DEFAULT_FAIRNESS_PROFILE_NAME } from './storage/constants';
import { profileOrder } from './storage/records';
import type { FairnessEventStore } from './storage/types';

const ACTIVE_KEY = 'mbr_fairness_active_profile';

export function isFairnessMode(value: unknown): value is FairnessMode {
  return value === 'simple' || value === 'complete';
}

function normalizeProfileName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 256) throw new Error('Fairness profile name is invalid');
  return name;
}

function profileNameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function hasProfileName(profiles: readonly FairnessProfile[], name: string, exceptId?: string): boolean {
  const key = profileNameKey(name);
  return profiles.some((profile) => profile.id !== exceptId && profileNameKey(profile.name) === key);
}

function uniqueImportedProfileName(profiles: readonly FairnessProfile[], requestedName: string): string {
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

/**
 * Profile metadata is shared through IndexedDB. The selected profile is
 * document-local. All writes run inside the coordinator's origin lock.
 */
export class ProfileDirectory {
  private rows: FairnessProfile[] = [];
  private version = 0;
  private selected = readSessionStorage(ACTIVE_KEY) ?? DEFAULT_FAIRNESS_PROFILE_ID;
  constructor(
    private readonly store: FairnessEventStore,
    private readonly now: () => number,
    private readonly createId: (prefix: string) => string
  ) {}

  get activeId(): string {
    return this.selected;
  }
  get active(): FairnessProfile | undefined {
    return this.rows.find((profile) => profile.id === this.selected);
  }
  get profiles(): readonly FairnessProfile[] {
    return this.rows;
  }

  async initialize(): Promise<void> {
    const profiles = (await this.store.loadProfiles?.()) ?? [];
    if (!profiles.length) {
      const timestamp = this.store.loadProfiles ? this.now() : 0;
      const profile = {
        id: DEFAULT_FAIRNESS_PROFILE_ID,
        name: DEFAULT_FAIRNESS_PROFILE_NAME,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      if (this.store.loadProfiles) await this.store.saveProfile?.(profile);
      this.rows = [profile];
    } else this.rows = profiles.map((profile) => ({ ...profile }));
    this.version++;
    if (!this.active) this.select(this.rows[0].id);
  }

  async refresh(): Promise<boolean> {
    if (!this.store.loadProfiles) return false;
    const version = this.version;
    const rows = await this.store.loadProfiles();
    if (this.version !== version) return false;
    if (
      rows.length === this.rows.length &&
      rows.every((row, index) => {
        const current = this.rows[index];
        return (
          current.id === row.id &&
          current.name === row.name &&
          current.updatedAt === row.updatedAt &&
          current.createdAt === row.createdAt
        );
      })
    )
      return false;
    this.rows = rows.map((row) => ({ ...row }));
    this.version++;
    return true;
  }

  private requireProfile(id: string): FairnessProfile {
    const current = this.rows.find((profile) => profile.id === id);
    if (!current) throw new Error('Fairness profile was not found');
    return current;
  }

  select(id: string): void {
    this.requireProfile(id);
    this.selected = id;
    writeSessionStorage(ACTIVE_KEY, id);
  }

  private assertNameAvailable(name: string, exceptId?: string): void {
    if (hasProfileName(this.rows, name, exceptId)) throw new Error('Fairness profile name is already in use');
  }

  private async add(name: string, events?: readonly FairnessEvent[]): Promise<FairnessProfile> {
    this.assertNameAvailable(name);
    const id = this.createId('profile');
    if (this.rows.some((profile) => profile.id === id)) throw new Error('Fairness profile already exists');
    const timestamp = this.now();
    const profile = { id, name, createdAt: timestamp, updatedAt: timestamp };
    if (events && this.store.createProfileWithEvents) await this.store.createProfileWithEvents(profile, events);
    else {
      if (!this.store.saveProfile) throw new Error('Fairness profiles are unavailable');
      await this.store.saveProfile(profile);
      if (events) await this.store.replace(events, id);
    }
    this.version++;
    this.rows = [...this.rows.filter((item) => item.id !== id), profile].sort(profileOrder);
    return { ...profile };
  }

  async create(name: string): Promise<FairnessProfile> {
    await this.refresh();
    return this.add(normalizeProfileName(name));
  }

  async rename(id: string, value: string): Promise<boolean> {
    const name = normalizeProfileName(value);
    if (!this.store.saveProfile) throw new Error('Fairness profiles are unavailable');
    await this.refresh();
    const current = this.requireProfile(id);
    if (name === current.name) return false;
    this.assertNameAvailable(name, id);
    const updated = { ...current, name, updatedAt: this.now() };
    await this.store.saveProfile(updated);
    this.rows = this.rows.map((profile) => (profile.id === id ? updated : profile));
    this.version++;
    return true;
  }

  async importData(data: FairnessExport): Promise<FairnessProfile> {
    await this.refresh();
    const name = data.profile?.name ?? `Imported ${new Date(this.now()).toLocaleDateString()}`;
    return this.add(uniqueImportedProfileName(this.rows, name), data.events);
  }

  async duplicate(sourceId: string, value: string): Promise<FairnessProfile> {
    const name = normalizeProfileName(value);
    await this.refresh();
    this.requireProfile(sourceId);
    this.assertNameAvailable(name);
    // Only roster metadata is copied. Never duplicate a source's winner
    // history or allocate a second set of its immutable marble snapshots.
    const source = await this.store.load(sourceId);
    const { participants } = projectFairnessEvents(source, { reusePreparedSnapshotArrays: true });
    const events: FairnessEvent[] = [
      { ...createBaseEvent('epochStarted', this.now, this.createId), epochId: this.createId('epoch') },
    ];
    for (const { displayName, active, excluded } of participants)
      events.push({
        ...createBaseEvent('participantDiscovered', this.now, this.createId),
        participantId: this.createId('participant'),
        displayName,
        active,
        excluded,
      });
    return this.add(name, events);
  }
}
