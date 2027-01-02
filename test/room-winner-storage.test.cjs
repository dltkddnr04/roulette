const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { transactionSync } = require('./sqlite-transaction.cjs');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { RoomStorage } = loadTypeScriptModule('src/room/server/storage.ts');

function fixture(t, legacy = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  if (legacy) {
    db.exec(
      'CREATE TABLE room_avatars (seq INTEGER PRIMARY KEY, participantId TEXT NOT NULL, image TEXT NOT NULL, broadcast INTEGER NOT NULL)'
    );
    db.prepare('INSERT INTO room_avatars VALUES (?, ?, ?, ?)').run(0, 'legacy', 'small-legacy', 0);
  }
  let fail;
  const database = {
    transactionSync: transactionSync(db),
    sql: {
      exec(query, ...bindings) {
        if (fail?.test(query)) throw new Error('injected failure');
        return db.prepare(query).all(...bindings);
      },
    },
  };
  const storage = new RoomStorage(database);
  const state = {
    revision: 1,
    hostTokenHash: 'hash',
    participants: [],
    donationIds: [],
    chatIds: [],
    pendingSyncRequests: [],
  };
  return {
    db,
    storage,
    state,
    database,
    fail: (pattern) => {
      fail = pattern;
    },
  };
}

test('legacy avatars remain readable and winner images stay outside paged reads', (t) => {
  const { storage, database } = fixture(t, true);
  assert.equal(storage.winnerAvatar('legacy'), undefined);
  storage.storeAvatar(1, 'qr', 'small-qr', false, 'winner-qr');
  storage.storeAvatar(2, 'stream', 'small-stream', true, 'winner-stream');
  assert.deepEqual(
    storage.readAvatars(-1, 10).map((row) => row.image),
    ['small-legacy', 'small-qr', 'small-stream']
  );
  const reopened = new RoomStorage(database);
  assert.equal(reopened.winnerAvatar('qr'), 'winner-qr');
  assert.equal(reopened.winnerAvatar('stream'), 'winner-stream');
  reopened.clearAvatars(true);
  assert.equal(reopened.winnerAvatar('stream'), undefined);
  assert.equal(reopened.winnerAvatar('qr'), 'winner-qr');
  reopened.clearAvatars();
  assert.equal(reopened.winnerAvatar('qr'), undefined);
});

test('replacement and removal delete the previous winner, including ID reuse', (t) => {
  const { storage, state } = fixture(t);
  storage.write(state, { type: 'store', order: 1, participantId: 'one', image: 'small', winnerAvatar: 'large' });
  storage.write(state, { type: 'store', order: 1, participantId: 'two', image: 'new-small' });
  assert.equal(storage.winnerAvatar('one'), undefined);
  storage.write(state, {
    type: 'store',
    order: 1,
    participantId: 'two',
    image: 'new-small',
    winnerAvatar: 'new-large',
  });
  storage.write(state, { type: 'remove', order: 1 });
  assert.equal(storage.winnerAvatar('two'), undefined);
  assert.deepEqual(storage.readAvatars(-1, 10), []);
});

test('winner insert failure rolls back the regular avatar and room state', (t) => {
  const f = fixture(t);
  f.storage.write(f.state, { type: 'store', order: 1, participantId: 'one', image: 'old', winnerAvatar: 'old-large' });
  f.fail(/^INSERT OR REPLACE INTO room_winner_avatars/);
  assert.throws(
    () =>
      f.storage.write(
        { ...f.state, revision: 2 },
        {
          type: 'store',
          order: 1,
          participantId: 'two',
          image: 'new',
          winnerAvatar: 'new-large',
        }
      ),
    /injected failure/
  );
  assert.equal(f.storage.read().revision, 1);
  assert.equal(f.storage.readAvatars(-1, 10)[0].image, 'old');
  assert.equal(f.storage.winnerAvatar('one'), 'old-large');
  assert.throws(() => f.storage.storeAvatar(2, 'two', 'new', false, 'new-large'), /injected failure/);
  assert.equal(f.storage.readAvatars(-1, 10).length, 1);
});
