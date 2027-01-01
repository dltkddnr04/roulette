const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { transactionSync } = require('./sqlite-transaction.cjs');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { parsePersistedState } = loadTypeScriptModule('src/room/server/stateCodec.ts');
const { RoomStorage } = loadTypeScriptModule('src/room/server/storage.ts');
const { SHARED_ROOM_PROTOCOL_VERSION: version } = loadTypeScriptModule('src/sharedRoomProtocol.ts');

const hash = 'a'.repeat(64);
function record(overrides = {}) {
  return {
    protocolVersion: version,
    roomCode: 'ABCDEFGHJK',
    revision: 2,
    createdAt: 100,
    updatedAt: 200,
    expiresAt: 10000,
    status: 'open',
    mode: 'both',
    joinsOpen: true,
    qrPaused: false,
    roundEntryPolicy: 'next',
    participants: [{ participantId: 'guest-1', displayName: 'Alice', joinedAt: 150, order: 0, resumeTokenHash: hash }],
    donationIds: [],
    chatIds: [],
    pendingSyncRequests: [],
    hostTokenHash: hash,
    nextParticipantOrder: 1,
    nextSequence: 0,
    ...overrides,
  };
}

test('legacy records migrate defaults and preserve legacy broadcast members', () => {
  for (const protocolVersion of [1, 2, 3, 4, 5]) {
    const old = record({ protocolVersion, joinsOpen: false });
    for (const key of ['mode', 'qrPaused', 'roundEntryPolicy', 'donationIds', 'chatIds', 'pendingSyncRequests'])
      delete old[key];
    old.participants.push({
      participantId: 'viewer',
      displayName: 'Viewer',
      joinedAt: 151,
      order: 1,
      source: 'soop',
      identity: hash,
      marbles: 3,
      chatJoined: true,
    });
    const migrated = parsePersistedState(old);
    assert.equal(migrated.protocolVersion, version);
    assert.equal(migrated.mode, 'both');
    assert.equal(migrated.qrPaused, true);
    assert.equal(migrated.roundEntryPolicy, 'next');
    assert.deepEqual(migrated.pendingSyncRequests, []);
    assert.deepEqual(migrated.participants, old.participants);
    assert.deepEqual(parsePersistedState(migrated), migrated);
  }
});

test('restored rounds share replay validation, migrate playback and own their mutable arrays', () => {
  const replay = {
    version: 1,
    seed: 0,
    mapIndex: 0,
    participants: ['Alice'],
    winnerRange: { start: 0, end: 0 },
    skillsEnabled: false,
  };
  const old = record({
    protocolVersion: 2,
    donationIds: [hash],
    chatIds: [hash],
    preparation: { id: 'p', expiresAt: 300, roster: ['Alice'] },
    scheduledRound: { roundId: 'r', sequence: 1, replay, startAt: 750, status: 'scheduled' },
    lastResult: { roundId: 'prior', winners: ['Alice'], reportedAt: 100 },
  });
  const parsed = parsePersistedState(old);
  assert.deepEqual(parsed.scheduledRound, {
    ...old.scheduledRound,
    playback: { speed: 1, fastForward: false },
    playbackEffectiveAt: 750,
    playbackSequence: 0,
  });
  assert.deepEqual(parsePersistedState(parsed), parsed);
  for (const [restored, original] of [
    [parsed.preparation.roster, old.preparation.roster],
    [parsed.scheduledRound.replay.participants, replay.participants],
    [parsed.lastResult.winners, old.lastResult.winners],
    [parsed.donationIds, old.donationIds],
    [parsed.chatIds, old.chatIds],
  ]) {
    original.length = 0;
    assert.equal(restored.length, 1);
  }
  assert.equal(
    parsePersistedState({ ...parsed, scheduledRound: { ...parsed.scheduledRound, playbackSequence: -1 } }),
    null
  );
  assert.equal(parsePersistedState({ ...parsed, preparation: null }), null);
});

test('invalid persisted records fail closed without partially recovering members', () => {
  const pending = { requestId: 'req', participantId: 'guest-1', roundId: 'round', createdAt: 100, expiresAt: 200 };
  const invalid = [
    null,
    [],
    record({ protocolVersion: version + 1 }),
    record({ mode: undefined }),
    record({ mode: 'broadcast', joinsOpen: true }),
    record({ revision: -1 }),
    record({ hostTokenHash: 'not-a-hash' }),
    record({ donationIds: [null] }),
    record({ participants: [{ ...record().participants[0], resumeTokenHash: 'bad' }] }),
    record({ participants: [{ ...record().participants[0], displayName: 'a,b' }] }),
    record({ pendingSyncRequests: [pending, pending] }),
    record({ pendingSyncRequests: [{ ...pending, expiresAt: 100 }] }),
    record({ preparation: { id: 'p', expiresAt: 200, roster: ['bad\nname'] } }),
    record({ scheduledRound: {} }),
    record({ lastResult: {} }),
    record({ hostDisconnectCheckAt: 'soon' }),
  ];
  for (const value of invalid) assert.equal(parsePersistedState(value), null);
});

test('SQLite storage survives restart, isolates images, and rejects malformed JSON', () => {
  const db = new DatabaseSync(':memory:');
  const queries = [];
  const sql = {
    exec(query, ...bindings) {
      queries.push(query);
      return db.prepare(query).all(...bindings);
    },
  };
  try {
    const storage = new RoomStorage({ sql, transactionSync: transactionSync(db) });
    assert.equal(storage.read(), null);
    storage.write(record());
    storage.storeAvatar(0, 'guest-1', 'photo', false);
    storage.storeAvatar(1, 'viewer', 'broadcast-photo', true);
    const restarted = new RoomStorage({ sql, transactionSync: transactionSync(db) });
    assert.deepEqual(restarted.read(), record());
    const reads = queries.filter((query) => query.startsWith('SELECT'));
    assert.ok(reads.every((query) => !query.includes('image')));
    assert.deepEqual(restarted.readAvatars(0, 2), [{ seq: 1, participantId: 'viewer', image: 'broadcast-photo' }]);
    restarted.clearAvatars(true);
    assert.deepEqual(restarted.readAvatars(-1, 2), [{ seq: 0, participantId: 'guest-1', image: 'photo' }]);
    db.prepare('UPDATE room_state SET value = ?').run('{broken');
    assert.equal(new RoomStorage({ sql, transactionSync: transactionSync(db) }).read(), null);
    restarted.delete();
    assert.equal(restarted.read(), null);
    assert.deepEqual(restarted.readAvatars(-1, 2), []);
  } finally {
    db.close();
  }
});

test('a warm object owns one committed snapshot and never publishes a failed write', () => {
  const db = new DatabaseSync(':memory:');
  let selects = 0;
  let rejectWrites = false;
  const sql = {
    exec(query, ...bindings) {
      if (query.startsWith('SELECT')) selects++;
      if (rejectWrites && query.startsWith('INSERT')) throw new Error('write failed');
      return db.prepare(query).all(...bindings);
    },
  };
  try {
    const first = record({
      pendingSyncRequests: [
        { requestId: 'r', participantId: 'guest-1', roundId: 'round', createdAt: 100, expiresAt: 200 },
      ],
      scheduledRound: {
        roundId: 'round',
        sequence: 1,
        startAt: 200,
        status: 'running',
        playback: { speed: 1, fastForward: false },
        playbackEffectiveAt: 200,
        playbackSequence: 0,
        replay: {
          version: 1,
          seed: '1',
          mapIndex: 0,
          participants: ['Alice'],
          winnerRange: { start: 0, end: 0 },
          skillsEnabled: false,
        },
      },
    });
    const expected = structuredClone(first);
    const storage = new RoomStorage({ sql, transactionSync: transactionSync(db) });
    storage.write(first);
    first.participants.length = 0;
    first.scheduledRound.status = 'cancelled';
    const other = storage.read();
    other.participants.length = 0;
    other.pendingSyncRequests.pop();
    other.donationIds.push(hash);
    other.chatIds.push(hash);
    other.scheduledRound.status = 'finished';
    rejectWrites = true;
    assert.throws(() => storage.write(other), /write failed/);
    assert.deepEqual(storage.read(), expected);
    assert.equal(selects, 0);
    const restarted = new RoomStorage({ sql, transactionSync: transactionSync(db) });
    assert.deepEqual(restarted.read(), expected);
    assert.deepEqual(restarted.read(), expected);
    assert.equal(selects, 1);
    restarted.delete();
    assert.equal(restarted.read(), null);
  } finally {
    db.close();
  }
});

const { RoomAlarms, nextRoomDeadline } = loadTypeScriptModule('src/room/server/alarms.ts');

test('alarm scheduling selects the earliest deadline and re-arms after firing or failed writes', async () => {
  const at = Date.now() + 10000;
  const order = [];
  let fail = true;
  const alarms = new RoomAlarms({
    async setAlarm(when) {
      order.push(when);
      if (fail) throw new Error('quota');
    },
    deleteAlarm() {
      order.push('deleted');
    },
  });
  const state = record({
    expiresAt: at + 10,
    scheduledRound: { status: 'scheduled', startAt: at + 3 },
    preparation: { expiresAt: at + 4 },
    hostDisconnectCheckAt: at + 2,
    pendingSyncRequests: [{ expiresAt: at + 1 }, { expiresAt: at }],
  });
  assert.equal(nextRoomDeadline(state), at);
  await assert.rejects(alarms.schedule(state), /quota/);
  fail = false;
  await Promise.all([alarms.schedule(state), alarms.schedule(state)]);
  await alarms.schedule(state);
  alarms.fired();
  await alarms.schedule(state);
  state.pendingSyncRequests = [];
  await alarms.schedule(state);
  state.hostDisconnectCheckAt = undefined;
  await alarms.schedule(state);
  state.scheduledRound.status = 'running';
  await alarms.schedule(state);
  state.preparation = undefined;
  await alarms.schedule(state);
  await alarms.clear();
  await alarms.schedule(state);
  assert.deepEqual(order, [at, at, at, at + 2, at + 3, at + 4, at + 10, 'deleted', at + 10]);
});

test('a failed older alarm request cannot invalidate a later one', async () => {
  let rejectFirst;
  const calls = [];
  const alarms = new RoomAlarms({
    setAlarm(when) {
      calls.push(when);
      if (calls.length === 1)
        return new Promise((_, reject) => {
          rejectFirst = reject;
        });
    },
  });
  const state = record({ expiresAt: Date.now() + 10000 });
  const first = alarms.schedule(state);
  const duplicate = alarms.schedule(state);
  state.hostDisconnectCheckAt = state.expiresAt - 200;
  await alarms.schedule(state);
  rejectFirst(new Error('older'));
  await Promise.all([assert.rejects(first, /older/), assert.rejects(duplicate, /older/)]);
  await alarms.schedule(state);
  assert.deepEqual(calls, [state.expiresAt, state.hostDisconnectCheckAt]);
});

test('a delayed successful alarm write cannot displace a newer start deadline or cancel it after recreation', async () => {
  const now = Date.now();
  const initial = record({ expiresAt: now + 100000 });
  const scheduled = record({
    expiresAt: initial.expiresAt,
    scheduledRound: { status: 'scheduled', startAt: now + 1000 },
  });
  for (const stale of ['late-expiry', 'late-delete', 'late-start']) {
    let stored = null;
    const gate = Promise.withResolvers();
    let writes = 0;
    const write = async (value) => {
      if (++writes === 1) await gate.promise;
      stored = value;
    };
    const alarms = new RoomAlarms({ setAlarm: write, deleteAlarm: () => write(null) });
    const first = stale === 'late-delete' ? alarms.clear() : alarms.schedule(initial);
    const removing = stale === 'late-start';
    if (removing) await alarms.clear();
    else await alarms.schedule(scheduled);
    gate.resolve();
    await first;
    if (!removing) await alarms.schedule(scheduled);
    assert.equal(stored, removing ? null : scheduled.scheduledRound.startAt, stale);
    assert.equal(writes, 3, stale);
  }
});

test('ordered or coalesced alarm effects incur no corrective writes', async () => {
  const at = Date.now() + 10000;
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const calls = [];
  const alarms = new RoomAlarms({
    setAlarm(time) {
      calls.push(time);
      return gates[calls.length - 1].promise;
    },
  });
  const first = alarms.schedule(record({ expiresAt: at + 20 }));
  const second = alarms.schedule(record({ expiresAt: at }));
  const duplicate = alarms.schedule(record({ expiresAt: at }));
  gates[0].resolve();
  await first;
  gates[1].resolve();
  await Promise.all([second, duplicate]);
  assert.deepEqual(calls, [at + 20, at]);
});
