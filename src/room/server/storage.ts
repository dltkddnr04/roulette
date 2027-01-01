import { isRecord, isSafeInteger } from '../protocol/guards';
import { type PersistedRoomState, parsePersistedState } from './stateCodec';

interface SqlCursorLike {
  toArray?: () => unknown[];
  [Symbol.iterator]?: () => Iterator<unknown>;
}

export interface RoomSqlStorage {
  exec(query: string, ...bindings: unknown[]): unknown;
}

export interface StoredAvatarRow {
  seq: number;
  participantId: string;
  image: string;
}

function rowsFromSqlResult(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== 'object') return [];
  const cursor = result as SqlCursorLike;
  if (typeof cursor.toArray === 'function') return cursor.toArray();
  if (typeof cursor[Symbol.iterator] === 'function') return Array.from(cursor as Iterable<unknown>);
  return [];
}

// Each event owns the collections it may mutate. Participant records, replay
// data, results, preparation and sync requests are readonly and replaced whole.
// One committed snapshot is enough for a warm object, even during a join burst.
function forkRoom(state: PersistedRoomState): PersistedRoomState {
  return {
    ...state,
    participants: state.participants.slice(),
    donationIds: state.donationIds.slice(),
    chatIds: state.chatIds.slice(),
    pendingSyncRequests: state.pendingSyncRequests.slice(),
    ...(state.scheduledRound && { scheduledRound: { ...state.scheduledRound } }),
  };
}

// SQLite is synchronous in Durable Objects. Keep the persisted JSON format and
// avatar table independent so ordinary room updates never read image payloads.
export class RoomStorage {
  // This object is the sole writer. Hibernation discards this cache and a
  // fresh instance decodes the authoritative row, including any migrations.
  private committed?: PersistedRoomState;

  constructor(private readonly sql: RoomSqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS room_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      value TEXT NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS room_avatars (
      seq INTEGER PRIMARY KEY, participantId TEXT NOT NULL, image TEXT NOT NULL, broadcast INTEGER NOT NULL
    )`);
  }

  read(): PersistedRoomState | null {
    if (this.committed) return forkRoom(this.committed);
    const rows = rowsFromSqlResult(this.sql.exec('SELECT value FROM room_state WHERE id = ?', 1));
    const row = rows[0];
    const serialized = typeof row === 'string' ? row : isRecord(row) ? row.value : undefined;
    if (typeof serialized !== 'string') return null;
    let value: unknown;
    try {
      value = JSON.parse(serialized);
    } catch {
      return null;
    }
    const state = parsePersistedState(value);
    if (state) this.committed = forkRoom(state);
    return state;
  }

  write(state: PersistedRoomState): void {
    this.sql.exec(
      `INSERT INTO room_state (id, value) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
      1,
      JSON.stringify(state)
    );
    // Never publish speculative changes after a failed SQL write.
    this.committed = forkRoom(state);
  }

  delete(): void {
    this.clearAvatars();
    this.sql.exec('DELETE FROM room_state WHERE id = ?', 1);
    this.committed = undefined;
  }

  storeAvatar(seq: number, participantId: string, image: string, broadcast: boolean): void {
    this.sql.exec(
      'INSERT OR REPLACE INTO room_avatars (seq, participantId, image, broadcast) VALUES (?, ?, ?, ?)',
      seq,
      participantId,
      image,
      broadcast ? 1 : 0
    );
  }

  readAvatars(after: number, limit: number): StoredAvatarRow[] {
    const rows = rowsFromSqlResult(
      this.sql.exec(
        'SELECT seq, participantId, image FROM room_avatars WHERE seq > ? ORDER BY seq LIMIT ?',
        after,
        limit
      )
    );
    const avatars: StoredAvatarRow[] = [];
    for (const row of rows) {
      if (
        isRecord(row) &&
        isSafeInteger(row.seq) &&
        typeof row.participantId === 'string' &&
        typeof row.image === 'string'
      )
        avatars.push({ seq: row.seq, participantId: row.participantId, image: row.image });
    }
    return avatars;
  }

  deleteAvatar(seq: number): void {
    this.sql.exec('DELETE FROM room_avatars WHERE seq = ?', seq);
  }

  clearAvatars(broadcastOnly = false): void {
    this.sql.exec(broadcastOnly ? 'DELETE FROM room_avatars WHERE broadcast = 1' : 'DELETE FROM room_avatars');
  }
}
