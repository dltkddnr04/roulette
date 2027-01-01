const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const p = loadTypeScriptModule('src/sharedRoomProtocol.ts');

const replay = {
  version: 1,
  seed: 'seed',
  mapIndex: 0,
  participants: ['Alice*2', 'Bob'],
  winnerRange: { start: 0, end: 1 },
  skillsEnabled: true,
};
const playback = { speed: 1, fastForward: false };
const round = { roundId: 'r', sequence: 1, replay, startAt: 100, status: 'scheduled' };
const snapshot = {
  protocolVersion: 6,
  roomCode: 'ABCDEFGHJK',
  revision: 0,
  createdAt: 1,
  updatedAt: 2,
  expiresAt: 3,
  status: 'open',
  mode: 'both',
  joinsOpen: true,
  participants: [{ participantId: 'p', displayName: '  Ａlice  ', joinedAt: 1, order: 0 }],
  scheduledRound: round,
};

test('snapshot decoding normalizes names and supplies legacy defaults without retaining unknown properties', () => {
  const parsed = p.parseRoomServerMessage({ type: 'snapshot', snapshot: { ...snapshot, extra: true }, extra: true });
  assert.deepEqual(parsed, {
    type: 'snapshot',
    snapshot: {
      ...snapshot,
      roundEntryPolicy: 'next',
      participants: [{ participantId: 'p', displayName: 'Alice', joinedAt: 1, order: 0 }],
      scheduledRound: { ...round, playback, playbackEffectiveAt: 100, playbackSequence: 0 },
    },
  });
  assert.notEqual(parsed.snapshot.scheduledRound.replay.participants, replay.participants);
  assert.notEqual(parsed.snapshot.participants, snapshot.participants);
});

test('invalid snapshots, replay counts, and malformed optional fields are rejected', () => {
  for (const patch of [
    { mode: 'standby', joinsOpen: true },
    { revision: -1 },
    { protocolVersion: 5 },
    { roundEntryPolicy: null },
    { preparation: { id: '' } },
    { participants: [{ participantId: 'p', displayName: 'A/B', joinedAt: 1, order: 0 }] },
    { participants: [{ participantId: 'p', displayName: 'A', joinedAt: 1, order: 0, marbles: 1 }] },
    { scheduledRound: { ...round, playback: null } },
    { scheduledRound: { ...round, replay: { ...replay, participants: ['A*1001'] } } },
  ])
    assert.equal(p.parseRoomServerMessage({ type: 'snapshot', snapshot: { ...snapshot, ...patch } }), null);
  for (const value of [null, [], {}, { type: 'future' }, { type: 7 }]) {
    assert.equal(p.parseRoomServerMessage(value), null);
    assert.equal(p.parseRoomClientMessage(value), null);
  }
});

test('client messages preserve optional fields and reject invalid action combinations', () => {
  assert.deepEqual(p.parseRoomClientMessage({ type: 'host.schedule', requestId: 'x', replay, playback, extra: true }), {
    type: 'host.schedule',
    requestId: 'x',
    replay,
    playback,
  });
  assert.deepEqual(
    p.parseRoomClientMessage({
      type: 'host.playback-control',
      roundId: 'r',
      playback: { fastForward: true, extra: 1 },
    }),
    { type: 'host.playback-control', roundId: 'r', playback: { fastForward: true } }
  );
  assert.equal(p.parseRoomClientMessage({ type: 'host.playback-control', roundId: 'r', playback: {} }), null);
  assert.deepEqual(p.parseRoomClientMessage({ type: 'host.roster', action: 'clear-all', expectedRevision: 0 }), {
    type: 'host.roster',
    action: 'clear-all',
    expectedRevision: 0,
  });
  assert.equal(p.parseRoomClientMessage({ type: 'host.roster', action: 'pause', expectedRevision: 0 }), null);
  assert.equal(p.parseRoomClientMessage({ type: 'hello', protocolVersion: 6, role: 'guest', avatar: 'bad' }), null);
  assert.deepEqual(p.parseRoomClientMessage({ type: 'leave', extra: true }), { type: 'leave' });
});

test('round events enforce status and sequence and validate optional response fields', () => {
  assert.equal(p.parseRoomServerMessage({ type: 'round.started', round }), null);
  assert.equal(p.parseRoomServerMessage({ type: 'round.scheduled', requestId: '', round }), null);
  assert.equal(
    p.parseRoomServerMessage({ type: 'round.catchup-failed', requestId: 'x', roundId: 'r', reason: 'future' }),
    null
  );
  assert.deepEqual(
    p.parseRoomServerMessage({
      type: 'round.catchup-failed',
      requestId: 'x',
      roundId: 'r',
      reason: 'timeout',
      extra: 1,
    }),
    { type: 'round.catchup-failed', requestId: 'x', roundId: 'r', reason: 'timeout' }
  );
  assert.equal(
    p.parseRoomServerMessage({ type: 'pong', id: 'p', clientSentAt: 0, serverTime: 1, streamIds: ['bad'] }),
    null
  );
});

test('roster deltas reject inconsistent updates and ignore stale or foreign revisions', () => {
  const initial = p.parseRoomServerMessage({ type: 'snapshot', snapshot }).snapshot;
  const member = { participantId: 'q', displayName: 'Bob', joinedAt: 3, order: 1, source: 'twitch', marbles: 2 };
  const update = {
    type: 'roster.update',
    roomCode: snapshot.roomCode,
    revision: 1,
    updatedAt: 4,
    expiresAt: 5,
    people: 2,
    marbles: 3,
    members: [member],
  };
  const parsed = p.parseRoomServerMessage(update);
  assert.ok(parsed);
  assert.equal(p.applyRosterUpdate(initial, parsed).participants.length, 2);
  assert.equal(p.applyRosterUpdate(initial, { ...parsed, people: 3 }), null);
  assert.equal(p.applyRosterUpdate(initial, { ...parsed, revision: 0 }), initial);
  assert.equal(p.applyRosterUpdate(initial, { ...parsed, roomCode: 'ZZZZZZZZZZ' }), initial);
  assert.equal(p.applyRosterUpdate(initial, { ...parsed, members: [member, member] }), null);
});

test('all handshake and host control routes retain their discriminants', () => {
  const messages = [
    { type: 'hello', protocolVersion: 6, role: 'host', hostToken: 'secret', supportsPhysicsTickCatchUp: true },
    { type: 'avatar.sync' },
    { type: 'host.prepare', requestId: 'p' },
    { type: 'host.release', requestId: 'p' },
    { type: 'ping', id: 'p', clientSentAt: 2 },
    { type: 'host.cancel', roundId: 'r' },
    { type: 'host.close' },
    { type: 'guest.sync-request', requestId: 'x', roundId: 'r' },
    {
      type: 'host.sync-response',
      requestId: 'x',
      roundId: 'r',
      physicsTick: 0,
      sampledAt: 2,
      playback,
      playbackSequence: 0,
    },
    { type: 'host.result', roundId: 'r', winners: [] },
    { type: 'leave' },
  ];
  for (const message of messages) assert.deepEqual(p.parseRoomClientMessage(message), message);
});

test('dispatch rejects inherited object keys and unknown discriminants', () => {
  for (const type of ['constructor', '__proto__', 'toString', 'host.constructor', 'round.constructor']) {
    assert.equal(p.parseRoomClientMessage({ type }), null);
    assert.equal(p.parseRoomServerMessage({ type }), null);
  }
});

test('host samples and catch-up samples enforce the same tick, clock and playback boundaries', () => {
  const sample = { physicsTick: 0, sampledAt: 10, playback, playbackSequence: 0 };
  const host = { type: 'host.sync-response', requestId: 'x', roundId: 'r', ...sample };
  const catchup = { type: 'round.catchup', requestId: 'x', round: { ...round, status: 'running' }, ...sample };
  assert.ok(p.parseRoomClientMessage(host));
  assert.ok(p.parseRoomServerMessage(catchup));
  for (const patch of [
    { physicsTick: -1 },
    { physicsTick: 0.5 },
    { sampledAt: Number.NaN },
    { playback: { speed: 9, fastForward: false } },
    { playback: null },
    { playbackSequence: -1 },
  ]) {
    assert.equal(p.parseRoomClientMessage({ ...host, ...patch }), null);
    assert.equal(p.parseRoomServerMessage({ ...catchup, ...patch }), null);
  }
});

test('optional snapshot fields distinguish missing from invalid and hello preserves raw names', () => {
  const decoded = p.parseRoomServerMessage({
    type: 'snapshot',
    snapshot: {
      ...snapshot,
      preparation: undefined,
      lastResult: undefined,
      scheduledRound: undefined,
    },
  });
  assert.equal('preparation' in decoded.snapshot, false);
  assert.equal('scheduledRound' in decoded.snapshot, false);
  for (const field of ['preparation', 'lastResult', 'scheduledRound']) {
    assert.equal(p.parseRoomServerMessage({ type: 'snapshot', snapshot: { ...snapshot, [field]: null } }), null);
  }
  const hello = { type: 'hello', protocolVersion: 6, role: 'guest', displayName: '  Ａlice  ' };
  assert.deepEqual(p.parseRoomClientMessage(hello), hello);
  assert.equal(p.parseRoomClientMessage({ ...hello, resumeToken: '' }), null);
});

test('roster actions distinguish revision-guarded clears from viewer edits', () => {
  const edit = { type: 'edit-broadcast', participantId: 'p', expected: 1, marbles: 0 };
  assert.deepEqual(p.parseRoomClientMessage({ type: 'host.roster', action: edit }), {
    type: 'host.roster',
    action: edit,
  });
  assert.equal(p.parseRoomClientMessage({ type: 'host.roster', action: edit, expectedRevision: 1 }), null);
  assert.equal(p.parseRoomClientMessage({ type: 'host.roster', action: { ...edit, expected: 0 } }), null);
  assert.equal(p.parseRoomClientMessage({ type: 'host.roster', action: { ...edit, marbles: 1001 } }), null);
});

test('ordered batch updates preserve holes and old snapshots while changing existing counts and appending', () => {
  const participants = Array.from({ length: 900 }, (_, i) => ({
    source: 'twitch',
    participantId: String(i),
    joinedAt: 1,
    order: i * 2,
    displayName: `P${i}`,
    marbles: 1,
  }));
  const members = participants.slice(-63).map((p) => ({ ...p, marbles: p.marbles + 1 }));
  members.push({ participantId: 'new', order: 2100, joinedAt: 2, displayName: 'Guest' });
  const before = { ...snapshot, participants };
  const batch = {
    type: 'roster.update',
    roomCode: snapshot.roomCode,
    revision: 5,
    updatedAt: 4,
    expiresAt: 10,
    people: 901,
    marbles: 964,
    members,
  };
  const after = p.applyRosterUpdate(before, batch);
  assert.deepEqual(after.participants, [...participants.slice(0, -63), ...members]);
  assert.ok(before.participants.every((row) => row.marbles === 1));
  assert.equal(
    p.applyRosterUpdate(before, { ...batch, members: [{ ...members[0], order: 1 }, ...members.slice(1)] }),
    null
  );
});
