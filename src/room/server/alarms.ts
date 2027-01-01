import type { PersistedRoomState } from './stateCodec';

export interface AlarmStorage {
  setAlarm(timestamp: number): Promise<void> | void;
  deleteAlarm?: () => Promise<void> | void;
}

export function nextRoomDeadline(state: PersistedRoomState): number {
  let at = state.expiresAt;
  if (state.preparation) at = Math.min(at, state.preparation.expiresAt);
  if (state.scheduledRound?.status === 'scheduled') at = Math.min(at, state.scheduledRound.startAt);
  if (state.hostDisconnectCheckAt !== undefined) at = Math.min(at, state.hostDisconnectCheckAt);
  for (const request of state.pendingSyncRequests) at = Math.min(at, request.expiresAt);
  return at;
}

type AlarmRequest = { at: number; writing?: Promise<void> };

// The durable alarm is the source of truth across hibernation. Coalesce
// identical writes only within this instance and never delay an earlier task.
export class RoomAlarms {
  private current?: AlarmRequest;
  constructor(private readonly storage: AlarmStorage) {}

  fired() {
    this.current = undefined;
  }

  async schedule(state: PersistedRoomState) {
    const at = Math.max(Date.now() + 1, nextRoomDeadline(state));
    if (this.current?.at === at) return this.current.writing;

    const request: AlarmRequest = { at, writing: Promise.resolve(this.storage.setAlarm(at)) };
    this.current = request;
    try {
      await request.writing;
    } catch (error) {
      if (this.current === request) this.current = undefined;
      throw error;
    } finally {
      request.writing = undefined;
    }
  }

  async clear() {
    this.current = undefined;
    await this.storage.deleteAlarm?.();
  }
}
