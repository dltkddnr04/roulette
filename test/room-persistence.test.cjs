const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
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
    const storage = new RoomStorage(sql);
    assert.equal(storage.read(), null);
    storage.write(record());
    storage.storeAvatar(0, 'guest-1', 'photo', false);
    storage.storeAvatar(1, 'viewer', 'broadcast-photo', true);
    const restarted = new RoomStorage(sql);
    assert.deepEqual(restarted.read(), record());
    const reads = queries.filter((query) => query.startsWith('SELECT'));
    assert.ok(reads.every((query) => !query.includes('image')));
    assert.deepEqual(restarted.readAvatars(0, 2), [{ seq: 1, participantId: 'viewer', image: 'broadcast-photo' }]);
    restarted.clearAvatars(true);
    assert.deepEqual(restarted.readAvatars(-1, 2), [{ seq: 0, participantId: 'guest-1', image: 'photo' }]);
    db.prepare('UPDATE room_state SET value = ?').run('{broken');
    assert.equal(restarted.read(), null);
    restarted.delete();
    assert.equal(restarted.read(), null);
    assert.deepEqual(restarted.readAvatars(-1, 2), []);
  } finally {
    db.close();
  }
});
