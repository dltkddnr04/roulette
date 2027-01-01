import type { DurableFairnessSession } from './durableSession';
import { createBaseEvent } from './events';
import { FAIRNESS_MAX_NAME_LENGTH } from './model';
import {
  type ParsedFairnessEntry,
  parseFairnessEntries,
  participantNameKey,
  RosterBindings,
  type SyncedEntry,
  sameStrings,
} from './roster';

type ResolvedRoster = {
  inputs: readonly string[];
  groups: boolean;
  revision: number;
  entries: readonly SyncedEntry[];
};

function checkedName(input: string) {
  const name = input.trim();
  if (!name || name.length > FAIRNESS_MAX_NAME_LENGTH) throw new Error('Fairness participant name is invalid');
  return name;
}

/** Translate participant edits to events for one durable session. The last
 * successful input binding is the only source for rename-in-place detection. */
export class RosterEditor {
  private readonly bindings = new RosterBindings();
  private resolved: ResolvedRoster | undefined;

  constructor(
    private readonly session: DurableFairnessSession,
    private readonly beforeEdit: () => void,
    private readonly assertOperational: () => void
  ) {}

  reset(): void {
    this.bindings.reset();
    this.resolved = undefined;
  }

  private assertNameAvailable(name: string, exceptId?: string) {
    const { projection, manualRenames } = this.session.history;
    const key = participantNameKey(name);
    for (const { id, displayName } of projection.participants) {
      if (id === exceptId) continue;
      const alias = manualRenames.get(id);
      if (participantNameKey(displayName) === key || (alias && participantNameKey(alias) === key))
        throw new Error('Fairness participant name is already in use');
    }
  }

  async add(displayName: string): Promise<string> {
    const name = checkedName(displayName);
    this.beforeEdit();
    return this.session.mutate('participant-add', async () => {
      this.assertOperational();
      this.assertNameAvailable(name);
      await this.ensureEpoch();
      const participantId = this.session.createId('participant');
      if (this.session.history.participant(participantId)) throw new Error('Fairness participant ID is already in use');
      await this.session.append({
        ...createBaseEvent('participantDiscovered', this.session.now, this.session.createId),
        participantId,
        displayName: name,
        active: true,
        excluded: false,
      });
      return participantId;
    });
  }

  setActive(participantId: string, active: boolean): Promise<void> {
    this.beforeEdit();
    return this.session.mutate('participant-active', async () => {
      this.assertOperational();
      const participant = this.session.history.participant(participantId);
      if (!participant) throw new Error('Fairness participant was not found');
      if (participant.active === active) return;
      await this.ensureEpoch();
      await this.session.append({
        ...createBaseEvent('participantParticipationChanged', this.session.now, this.session.createId),
        participantId,
        active,
      });
    });
  }

  setExcluded(participantId: string, excluded: boolean): Promise<void> {
    this.beforeEdit();
    return this.session.mutate('participant-exclusion', async () => {
      const participant = this.session.history.participant(participantId);
      if (participant?.excluded === excluded) return;
      this.assertOperational();
      if (!participant) throw new Error('Fairness participant was not found');
      await this.ensureEpoch();
      await this.session.append({
        ...createBaseEvent('participantExclusionChanged', this.session.now, this.session.createId),
        participantId,
        excluded,
      });
    });
  }

  async rename(participantId: string, displayName: string): Promise<void> {
    const name = checkedName(displayName);
    this.beforeEdit();
    return this.session.mutate('participant-rename', async () => {
      const participant = this.session.history.participant(participantId);
      if (participant?.displayName === name) return;
      this.assertOperational();
      if (!participant) throw new Error('Fairness participant was not found');
      this.assertNameAvailable(name, participantId);
      await this.ensureEpoch();
      const rawInput = this.bindings.memberName(participantId);
      await this.session.append({
        ...createBaseEvent('participantRenamed', this.session.now, this.session.createId),
        participantId,
        displayName: name,
        ...(rawInput ? { rawInput } : {}),
      });
    });
  }

  private async ensureEpoch(): Promise<void> {
    if (this.session.history.projection.currentEpochId) return;
    await this.session.append({
      ...createBaseEvent('epochStarted', this.session.now, this.session.createId),
      epochId: this.session.createId('epoch'),
    });
  }

  private lookup(inputs: readonly string[], groups: boolean) {
    const last = this.resolved;
    return last &&
      last.revision === this.session.history.identityVersion &&
      last.groups === groups &&
      sameStrings(last.inputs, inputs)
      ? last.entries
      : undefined;
  }

  async synchronize(inputs: readonly string[], groups: boolean, check: () => void): Promise<readonly SyncedEntry[]> {
    // Parse edits outside the lock. A hit still has to pass the durable
    // version check under the lock before it can be returned.
    const parsed = this.lookup(inputs, groups) ? undefined : parseFairnessEntries(inputs, groups);
    return this.session.mutate('participant-sync', () => this.synchronizeOwned(inputs, groups, check, parsed));
  }

  /** Ordinary draws and epoch changes already hold the lock. Do not
   * enqueue a second mutation behind the one waiting for this result. */
  async synchronizeOwned(
    inputs: readonly string[],
    groups: boolean,
    check?: () => void,
    parsed?: readonly ParsedFairnessEntry[]
  ): Promise<readonly SyncedEntry[]> {
    check?.();
    const cached = this.lookup(inputs, groups);
    if (cached) return cached;
    const rows = parsed ?? parseFairnessEntries(inputs, groups);
    await this.ensureEpoch();
    check?.();
    const { history, now, createId } = this.session;
    const plan = this.bindings.plan(rows, history.projection, history.manualRenames, now, createId);
    check?.();
    await this.session.appendAll(plan.changes);
    check?.();
    plan.commit();
    this.resolved = { inputs: inputs.slice(), groups, revision: history.identityVersion, entries: plan.entries };
    return plan.entries;
  }
}
