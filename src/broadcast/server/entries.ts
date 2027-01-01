import {
  entriesPaused,
  isValidRoomDisplayName,
  normalizeRoomDisplayName,
  SHARED_ROOM_MAX_PARTICIPANTS,
} from '../../sharedRoomProtocol';
import type { StreamActivity } from '../control';
import { isPlatform, MAX_ENTRY_BATCH, type Platform, platforms } from '../platforms';
import { type EntryRules, validWonRate } from '../rules';
import type { BroadcastEvent } from './types';

/** Only this normalized form can reach roster storage. No raw IDs, messages or credentials. */
export type BroadcastEntry = Readonly<{
  source: Platform;
  identity: string;
  eventId: string;
  displayName: string;
  kind: 'chat' | 'donation';
  count: number;
  cap: number;
}>;

export function donationMarbles(amount: number, rules: EntryRules): number {
  return calculateGrant(amount, rules) ?? 0;
}

// A valid gift below the threshold still has a receipt and a zero-marble notice.
function calculateGrant(amount: number, rules: EntryRules): number | null {
  if (
    !rules.donation ||
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    !Number.isSafeInteger(rules.cap) ||
    rules.cap < 1 ||
    rules.cap > SHARED_ROOM_MAX_PARTICIPANTS
  )
    return null;
  if (!rules.multiply) return 1;
  if (!Number.isSafeInteger(rules.step) || rules.step <= 0 || rules.step > 1_000_000_000) return null;
  if (rules.wonPerUnit === undefined) return Math.min(rules.cap, Math.floor(amount / rules.step));
  if (!validWonRate(rules.wonPerUnit)) return null;
  // Count hundredths of a won. Apply the cap before multiplication to keep
  // even the largest accepted donation inside the safe integer range.
  const rate = Math.round(rules.wonPerUnit * 100);
  const cost = rules.step * 100;
  if (amount >= (cost * rules.cap) / rate) return rules.cap;
  return Math.floor((amount * rate) / cost);
}

// Match stable IDs within this room without storing raw platform account IDs.
async function digest(parts: string[]): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type PendingEntry = () => Promise<BroadcastEntry>;

export function prepareEntry(
  room: string,
  source: Platform,
  event: BroadcastEvent,
  rules: EntryRules,
  commands: readonly string[]
): PendingEntry | null {
  if (!isPlatform(source)) return null;
  let count = 1;
  if (event.type === 'chat') {
    if (!rules.chat || !platforms[source].chat || !commands.includes(event.text.trim().toLowerCase())) return null;
  } else {
    const grant = calculateGrant(event.amount, rules);
    if (grant === null) return null;
    count = grant;
  }
  if (!event.userId.trim() || event.userId.length > 256 || !event.eventId || event.eventId.length > 1024) return null;
  // Preserve legitimate punctuation visually without ever injecting replay
  // grouping, multiplicity, weight or input-separator syntax.
  const displayName = normalizeRoomDisplayName(event.displayName)
    .replace(/[,*/+\\]/gu, '·')
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim();
  if (!isValidRoomDisplayName(displayName)) return null;
  const kind = event.type;
  const cap = kind === 'chat' ? 1 : rules.cap;
  const { userId, eventId: receipt } = event;
  // Only hash the bounded batch that is about to go out. A burst should not
  // enqueue thousands of Web Crypto operations or keep raw messages alive.
  return async () => {
    const [identity, eventId] = await Promise.all([
      digest([room, source, 'user', userId]),
      digest(kind === 'chat' ? [room, source, kind, userId, receipt] : [room, source, kind, receipt]),
    ]);
    return { source, identity, eventId, displayName, kind, count, cap };
  };
}

export type EntryAward = (index: number, displayName: string, marbles: number) => void;

export interface EntryTarget {
  readonly currentSnapshot: ({ status: string } & Parameters<typeof entriesPaused>[0]) | null;
  readonly roomCode: string;
  readonly status: 'connected' | 'closed';
  submitEntries(
    entries: readonly BroadcastEntry[],
    admitted?: (index: number, participantId: string) => void,
    awarded?: EntryAward
  ): Promise<{ limited: number }>;
  saveProfile?(participantId: string, image: string): void;
}

/** Coalesce bursts into a single write and fan-out, retaining order across
 * async hashing and retrying a transient room write. */
export class EntryQueue {
  private readonly queue: {
    resolve: PendingEntry;
    admitted?: (participantId: string) => void;
    // The original amount never enters the normalized roster or a replay.
    notice?: { amount?: number };
  }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<void> | undefined;
  private closed = false;
  private retries = 0;
  private acknowledged = 0;

  constructor(
    private readonly room: EntryTarget,
    private readonly report: (limited: number, failed: boolean) => void,
    private readonly publish?: (items: StreamActivity[]) => void
  ) {}

  receive(
    source: Platform,
    event: BroadcastEvent,
    rules: EntryRules & { notifications?: boolean },
    commands: readonly string[],
    admitted?: (participantId: string) => void
  ): void {
    const snapshot = this.room.currentSnapshot;
    if (this.closed || !snapshot || snapshot.status !== 'open' || entriesPaused(snapshot)) return;
    const entry = prepareEntry(this.room.roomCode, source, event, rules, commands);
    if (!entry) return;
    if (this.queue.length >= SHARED_ROOM_MAX_PARTICIPANTS) {
      this.report(1, true);
      return;
    }
    const notice = rules.notifications ? { amount: event.type === 'donation' ? event.amount : undefined } : undefined;
    this.queue.push({ resolve: entry, admitted, notice });
    this.schedule(180);
  }

  private schedule(delay: number) {
    if (this.timer !== undefined || this.closed || this.pending || !this.queue.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.send().catch(() => {});
    }, delay);
  }

  private send(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.room.status !== 'connected') {
      if (this.room.status !== 'closed') this.schedule(800);
      return Promise.reject(new Error('Shared room is not connected'));
    }
    const batch = this.queue.slice(0, MAX_ENTRY_BATCH);
    // Clearing the roster retires an in-flight batch. Never retry it or
    // remove new entries when its asynchronous write returns.
    const retired = () => this.closed || this.queue[0] !== batch[0];
    this.pending = Promise.all(batch.map(({ resolve }) => resolve()))
      .then(async (entries) => {
        if (retired()) return;
        if (this.room.currentSnapshot?.status !== 'open' || entriesPaused(this.room.currentSnapshot)) {
          this.queue.splice(0, batch.length);
          this.acknowledged += batch.length;
          return;
        }
        const items: StreamActivity[] = [];
        const receipt = await this.room.submitEntries(
          entries,
          (index, participantId) => {
            if (!retired()) batch[index]?.admitted?.(participantId);
          },
          (index, displayName, marbles) => {
            const notice = batch[index].notice;
            if (!notice) return;
            const { source } = entries[index];
            items.push(
              notice.amount === undefined
                ? { kind: 'join', source, displayName }
                : { kind: 'donation', source, displayName, amount: notice.amount, marbles }
            );
          }
        );
        if (retired()) return;
        this.acknowledged += batch.length;
        this.queue.splice(0, batch.length);
        this.retries = 0;
        if (receipt.limited) this.report(receipt.limited, false);
        if (items.length) this.publish?.(items);
      })
      .catch(() => {
        if (retired()) return;
        if (++this.retries >= 4) {
          this.queue.splice(0, batch.length);
          this.acknowledged += batch.length;
          this.retries = 0;
          this.report(batch.length, true);
        }
        throw new Error('Broadcast entries could not be confirmed.');
      })
      .finally(() => {
        this.pending = undefined;
        this.schedule(this.retries ? 1000 : 180);
      });
    return this.pending;
  }

  // Freeze at a finite boundary even when viewers continue joining.
  async flush(): Promise<void> {
    const target = this.acknowledged + this.queue.length;
    while (!this.closed && this.acknowledged < target) await this.send();
  }

  discard(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.acknowledged += this.queue.length;
    this.retries = 0;
    this.queue.length = 0;
  }

  close(): void {
    this.closed = true;
    this.discard();
  }
}
