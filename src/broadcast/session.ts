import type { StreamStatus } from './control';
import type { LoginFailure } from './login';

export type SessionStatus = 'idle' | 'authorizing' | StreamStatus | LoginFailure['reason'];

export function active(status: SessionStatus) {
  return status === 'authorizing' || status === 'connecting' || status === 'live' || status === 'retrying';
}
