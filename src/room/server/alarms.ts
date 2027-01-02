import { SHARED_ROOM_TTL_MS } from '../protocol/constants';
import type { PersistedRoomState } from './stateCodec';

export function refreshRoomExpiry(state: PersistedRoomState, now: number): boolean {
  const nextExpiry = Math.max(state.expiresAt, now + SHARED_ROOM_TTL_MS);
  if (nextExpiry === state.expiresAt) return false;
  state.expiresAt = nextExpiry;
  return true;
}

export interface AlarmStorage {
  setAlarm(timestamp: number): Promise<void> | void;
  deleteAlarm?: () => Promise<void> | void;
}

export function nextRoomDeadline(state: PersistedRoomState, extraDeadline?: number): number {
  let at = state.expiresAt;
  if (extraDeadline !== undefined) at = Math.min(at, extraDeadline);
  if (state.preparation) at = Math.min(at, state.preparation.expiresAt);
  if (state.scheduledRound?.status === 'scheduled') at = Math.min(at, state.scheduledRound.startAt);
  if (state.hostDisconnectCheckAt !== undefined) at = Math.min(at, state.hostDisconnectCheckAt);
  for (const request of state.pendingSyncRequests) at = Math.min(at, request.expiresAt);
  return at;
}

type AlarmRequest = { at: number | null; writing?: Promise<void> };

// The durable alarm is the source of truth across hibernation. Coalesce
// identical writes only within this instance and never delay an earlier task.
export class RoomAlarms {
  private current?: AlarmRequest;
  constructor(
    private readonly storage: AlarmStorage,
    private readonly extraDeadline: (state: PersistedRoomState) => number | undefined = () => undefined
  ) {}

  fired() {
    this.current = undefined;
  }

  schedule(state: PersistedRoomState): Promise<void> {
    const at = Math.max(Date.now() + 1, nextRoomDeadline(state, this.extraDeadline(state)));
    if (this.current?.at === at) return this.current.writing ?? Promise.resolve();
    return this.request(at);
  }

  clear(): Promise<void> {
    return this.request(null);
  }

  private request(at: number | null) {
    const request: AlarmRequest = { at };
    this.current = request;
    request.writing = this.apply(request);
    return request.writing;
  }

  private async apply(request: AlarmRequest): Promise<void> {
    try {
      if (request.at === null) await this.storage.deleteAlarm?.();
      else await this.storage.setAlarm(request.at);
    } catch (error) {
      if (this.current === request) this.current = undefined;
      throw error;
    } finally {
      request.writing = undefined;
    }

    // Do not serialize earlier deadlines behind a slow write. Only reassert
    // the target when an obsolete operation actually finishes *after* it.
    const latest = this.current;
    if (latest && latest.at !== request.at && !latest.writing) await this.request(latest.at);
  }
}
