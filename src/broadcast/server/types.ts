import type { BroadcastError } from '../control';

/** Only the room server sees provider identifiers, messages and payment amounts. */
export type BroadcastEvent = {
  eventId: string;
  userId: string;
  displayName: string;
} & ({ type: 'chat'; text: string } | { type: 'donation'; amount: number });

export type BroadcastConnection = {
  clientId: string;
  accessToken: string;
  chat: boolean;
  donation: boolean;
  /** Read the current setting without reopening the provider socket. */
  includeVideo?: () => boolean;
  includeAdBalloon?: () => boolean;
  signal: AbortSignal;
  onEvent: (event: BroadcastEvent) => void;
  onReady: () => void;
  onError: (reason: BroadcastError) => void;
};
