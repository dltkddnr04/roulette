import type { BroadcastError } from '../control';

/** A normalized provider event used by the broadcast connector. */
export type BroadcastEvent = {
  eventId: string;
  userId: string;
  displayName: string;
  /** Provider event creation time in Unix milliseconds, when available. */
  occurredAt?: number;
} & ({ type: 'chat'; text: string } | { type: 'donation'; amount: number });

export type BroadcastConnection = {
  clientId: string;
  accessToken: string;
  chat: boolean;
  donation: boolean;
  /** Read the current setting without reopening the provider socket. */
  includeVideo?: () => boolean;
  signal: AbortSignal;
  onEvent: (event: BroadcastEvent) => void;
  onReady: () => void;
  onError: (reason: BroadcastError) => void;
};

export type DirectConnection = Omit<BroadcastConnection, 'clientId' | 'accessToken'> & {
  /** A validated provider frame received while the subscription is live. */
  onHealthy?: () => void;
};
