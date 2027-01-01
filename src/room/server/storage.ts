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

// SQLite is synchronous in Durable Objects. Keep the persisted JSON format and
// avatar table independent so ordinary room updates never read image payloads.
export class RoomStorage {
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
    const rows = rowsFromSqlResult(this.sql.exec('SELECT value FROM room_state WHERE id = ?', 1));
    const row = rows[0];
    const serialized = typeof row === 'string' ? row : isRecord(row) ? row.value : undefined;
    if (typeof serialized !== 'string') return null;
    try {
      return parsePersistedState(JSON.parse(serialized) as unknown);
    } catch {
      return null;
    }
  }

  write(state: PersistedRoomState): void {
    this.sql.exec(
      `INSERT INTO room_state (id, value) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
      1,
      JSON.stringify(state)
    );
  }

  delete(): void {
    this.clearAvatars();
    this.sql.exec('DELETE FROM room_state WHERE id = ?', 1);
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
