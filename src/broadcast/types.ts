/** Only the host's adapter sees provider identifiers, messages and payment amounts. */
export type BroadcastEvent = {
  eventId: string;
  userId: string;
  displayName: string;
} & ({ type: 'chat'; text: string } | { type: 'donation'; amount: number });

export type BroadcastError = 'auth' | 'network' | 'permission' | 'unavailable' | 'ended' | 'overlay';

export type BroadcastConnection = {
  clientId: string;
  accessToken: string;
  chat: boolean;
  donation: boolean;
  signal: AbortSignal;
  onEvent: (event: BroadcastEvent) => void;
  onReady: () => void;
  onError: (reason: BroadcastError) => void;
};

export type BroadcastRequest = (
  action: string,
  data: Record<string, unknown>,
  signal: AbortSignal
) => Promise<Response>;

export type BroadcastConnector = (connection: BroadcastConnection, api: BroadcastRequest) => void | Promise<void>;
