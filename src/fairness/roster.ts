import type { FairnessEvent, FairnessProjection } from '../fairness';
import { parseName } from '../utils/utils';
import { createBaseEvent } from './events';
import { FAIRNESS_MAX_INPUT_LENGTH, FAIRNESS_MAX_NAME_LENGTH, type FairnessDrawEntrySnapshot } from './model';

// A synced entry is the part of a draw that is independent of its seed.
export type SyncedEntry = Omit<FairnessDrawEntrySnapshot, 'marbleIds'>;

export function sameRosterEntry(left: SyncedEntry, right: SyncedEntry): boolean {
  return (
    left.entryId === right.entryId &&
    left.weight === right.weight &&
    left.count === right.count &&
    left.displayName === right.displayName &&
    left.rawInput === right.rawInput &&
    sameStrings(left.memberIds, right.memberIds)
  );
}

export function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function participantNameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export function parseFairnessEntryName(name: string): string[] | null {
  const members: string[] = [];
  let current = '';
  for (let index = 0; index < name.length; index++) {
    const character = name[index];
    if (character === '\\' && name[index + 1] === '+') {
      current += '+';
      index++;
    } else if (character === '+') {
      const member = current.trim();
      if (!member) return null;
      members.push(member);
      current = '';
    } else {
      current += character;
    }
  }
  const member = current.trim();
  if (!member) return null;
  members.push(member);
  return members;
}

export type ParsedFairnessEntry = Readonly<{
  rawInput: string;
  displayName: string;
  memberNames: string[];
  weight: number;
  count: number;
}>;

export function parseFairnessEntries(inputs: readonly string[], parseGroups: boolean): ParsedFairnessEntry[] {
  const rows: ParsedFairnessEntry[] = [];
  const memberNames = new Set<string>();
  inputs.forEach((rawInput) => {
    if (rawInput.length > FAIRNESS_MAX_INPUT_LENGTH) throw new Error('Fairness group input is too long');
    const parsed = parseName(rawInput);
    if (!parsed) return;
    if (parsed.name.length > FAIRNESS_MAX_NAME_LENGTH) throw new Error('Fairness member or group name is too long');
    const names = parseGroups ? parseFairnessEntryName(parsed.name) : [parsed.name];
    if (!names) throw new Error('Fairness group contains an empty member');
    names.forEach((name) => {
      if (memberNames.has(name)) throw new Error('Fairness member cannot appear in multiple draw entries');
      memberNames.add(name);
    });
    rows.push({ rawInput, displayName: parsed.name, memberNames: names, weight: parsed.weight, count: parsed.count });
  });
  return rows;
}

type BindingRow = Readonly<{ names: readonly string[]; ids: readonly string[] }>;

/**
 * Resolve identities against the last committed input only. The caller
 * installs the next bindings after the entire event batch commits.
 */
export class RosterBindings {
  private rows: readonly BindingRow[] = [];

  reset(): void {
    this.rows = [];
  }
  memberName(id: string): string | undefined {
    for (const row of this.rows) {
      const at = row.ids.indexOf(id);
      if (at !== -1) return row.names[at];
    }
    return undefined;
  }

  private previousByName(): Map<string, string> {
    const bindings = new Map<string, string>();
    for (const row of this.rows) {
      for (let i = 0; i < row.ids.length; i++) {
        const key = participantNameKey(row.names[i]);
        if (!bindings.has(key)) bindings.set(key, row.ids[i]);
      }
    }
    return bindings;
  }

  plan(
    rows: readonly ParsedFairnessEntry[],
    projection: FairnessProjection,
    aliases: ReadonlyMap<string, string>,
    now: () => number,
    createId: (prefix: string) => string
  ) {
    const currentNames = new Set<string>();
    for (const row of rows) for (const name of row.memberNames) currentNames.add(participantNameKey(name));
    const previous = this.previousByName();
    const used = new Set<string>();
    const names = new Map<string, string>();
    // Only ambiguous keys need a Set. Most names map to one participant.
    const ids = new Map<string, string | Set<string>>();
    const addName = (id: string, name: string) => {
      const key = participantNameKey(name);
      const found = ids.get(key);
      if (found === undefined) ids.set(key, id);
      else if (typeof found !== 'string') found.add(id);
      else if (found !== id) ids.set(key, new Set([found, id]));
    };
    const removeName = (id: string, name: string) => {
      const key = participantNameKey(name);
      const found = ids.get(key);
      if (found === id) ids.delete(key);
      else if (found && typeof found !== 'string') {
        found.delete(id);
        if (found.size === 1) ids.set(key, found.values().next().value!);
      }
    };
    for (const { id, displayName } of projection.participants) {
      names.set(id, displayName);
      addName(id, displayName);
      const alias = aliases.get(id);
      if (alias) addName(id, alias);
    }
    const changes: FairnessEvent[] = [];
    const resolveMember = (name: string, prior: BindingRow | undefined, index: number): string => {
      const key = participantNameKey(name);
      const match = ids.get(key);
      if (match instanceof Set) throw new Error('Fairness member name is ambiguous');
      let id = match ?? previous.get(key);
      if (id && !names.has(id)) id = undefined;
      const priorId = prior?.ids[index];
      // Preserve identity for a true rename in place. A move to another
      // row must keep its original identity instead of being renamed.
      if (
        !id &&
        priorId &&
        !used.has(priorId) &&
        names.has(priorId) &&
        !currentNames.has(participantNameKey(prior.names[index]))
      )
        id = priorId;
      if (id && used.has(id)) throw new Error('Fairness member cannot appear in multiple draw entries');
      if (!id) {
        id = createId('participant');
        if (names.has(id)) throw new Error('Fairness participant ID is already in use');
        changes.push({
          ...createBaseEvent('participantDiscovered', now, createId),
          participantId: id,
          displayName: name,
          active: true,
          excluded: false,
        });
        names.set(id, name);
        addName(id, name);
      } else {
        const displayName = names.get(id);
        const alias = aliases.get(id);
        if (displayName !== undefined && displayName !== name && alias !== name) {
          changes.push({
            ...createBaseEvent('participantRenamed', now, createId),
            participantId: id,
            displayName: name,
            rawInput: name,
          });
          removeName(id, displayName);
          if (alias) removeName(id, alias);
          names.set(id, name);
          addName(id, name);
        }
      }
      used.add(id);
      return id;
    };
    const next: BindingRow[] = [];
    const entries = rows.map((row, i) => {
      const prior = this.rows[i]?.ids.length === row.memberNames.length ? this.rows[i] : undefined;
      const memberIds = row.memberNames.map((name, index) => resolveMember(name, prior, index));
      next.push({ names: row.memberNames, ids: memberIds });
      // Property order is also the v2 reservation key order.
      return {
        entryId: `entry-${i}`,
        memberIds,
        rawInput: row.rawInput,
        displayName: row.displayName,
        weight: row.weight,
        count: row.count,
      };
    });
    return {
      changes,
      entries,
      commit: () => {
        this.rows = next;
      },
    };
  }
}
