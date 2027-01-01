import type {
  FairnessDrawCancelledEvent,
  FairnessDrawConfirmedEvent,
  FairnessDrawFailedEvent,
  FairnessDrawPreparedEvent,
  FairnessEvent,
  FairnessProfile,
} from '../../fairness';
import type { Seed } from '../../utils/random';

/**
 * Durable, private preparation material for a future fairness draw.
 *
 * Reservations deliberately live outside the event log. They make the
 * physical draw information durable before Start without making an unused
 * speculative preparation visible in Fairness history.
 */
export type FairnessReservationRecord = Readonly<{
  profileId: string;
  reservationId: string;
  drawId: string;
  key: string;
  seed: Seed;
  winnerMarbleIds: readonly number[];
  winnerEntryIds: readonly string[];
  /** 0 is the normalized value for reservations written before versioning. */
  rulesetVersion: number;
  state: 'ready' | 'claimed';
  claimedAt?: number;
  draft: unknown;
}>;

export type FairnessReservationIdentity = Readonly<{
  /** Optional for callers written before profile-scoped reservations. */
  profileId?: string;
  reservationId: string;
  drawId: string;
  key: string;
  seed: Seed;
  rulesetVersion: number;
}>;

export type FairnessReservationClaimResult = 'claimed' | 'already-claimed' | 'missing' | 'mismatch';

export type FairnessReservationDiscardResult = 'discarded' | 'claimed' | 'missing' | 'mismatch';

export type FairnessInvalidReservationDiscardResult = 'discarded' | 'claimed' | 'valid' | 'missing';

export type FairnessHistoryStamp = Readonly<{
  revision: number;
  eventCount: number;
  tailEventId: string | null;
}>;

export type FairnessReservationTerminalEvent =
  | FairnessDrawConfirmedEvent
  | FairnessDrawFailedEvent
  | FairnessDrawCancelledEvent;

export interface FairnessEventStore {
  close?(): void;
  /** Return a detached log. Loaded events are treated as immutable. */
  load(profileId?: string): Promise<FairnessEvent[]>;
  loadHistorySnapshot?(profileId?: string): Promise<{ events: FairnessEvent[]; historyStamp: FairnessHistoryStamp }>;
  loadHistoryStamp?(profileId?: string): Promise<FairnessHistoryStamp>;
  loadProfiles?(): Promise<FairnessProfile[]>;
  saveProfile?(profile: FairnessProfile): Promise<void>;
  createProfileWithEvents?(profile: FairnessProfile, events: readonly FairnessEvent[]): Promise<void>;
  append(event: FairnessEvent, profileId?: string): Promise<void>;
  /** Append one logical change atomically and advance its history revision once. */
  appendMany?(events: readonly FairnessEvent[], profileId?: string): Promise<void>;
  replace(events: readonly FairnessEvent[], profileId?: string): Promise<void>;
  clear(profileId?: string): Promise<void>;
  /** Return detached rows, including drafts and winners. */
  loadReservations?(profileId?: string): Promise<FairnessReservationRecord[]>;
  hasQuarantinedClaimedReservations?(profileId?: string): Promise<boolean>;
  reserve?(reservation: FairnessReservationRecord): Promise<void>;
  removeReservation?(reservationId: string, expected?: FairnessReservationIdentity): Promise<void>;
  claimReservation?(
    reservationId: string,
    expected: FairnessReservationIdentity
  ): Promise<FairnessReservationClaimResult>;
  discardReadyReservation?(
    reservationId: string,
    expected: FairnessReservationIdentity
  ): Promise<FairnessReservationDiscardResult>;
  discardInvalidReadyReservation?(reservationId: string): Promise<FairnessInvalidReservationDiscardResult>;
  finalizeReservation?(
    reservationId: string,
    preparedEvent: FairnessDrawPreparedEvent,
    terminalEvent: FairnessReservationTerminalEvent,
    expected?: FairnessReservationIdentity
  ): Promise<void>;
  recoverClaimedReservation?(
    reservationId: string,
    preparedEvent: FairnessDrawPreparedEvent | null,
    terminalEvent: FairnessDrawCancelledEvent,
    expected?: FairnessReservationIdentity
  ): Promise<void>;
}
