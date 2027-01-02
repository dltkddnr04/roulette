const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { applyRoundCommand, advanceScheduledRound } = load('src/room/server/rounds.ts');
const { applyRosterCommand } = load('src/room/server/roster.ts');
const { roomSnapshot, rosterUpdate } = load('src/room/server/publicState.ts');
const { parseRoomServerMessage, SHARED_ROOM_START_LEAD_MS, SHARED_ROOM_CONTROL_LEAD_MS } =
  load('src/sharedRoomProtocol.ts');

function room() {
  return {
    protocolVersion: 6,
    roomCode: 'ABCDEFGHJK',
    createdAt: 10,
    updatedAt: 10,
    expiresAt: 100000,
    status: 'open',
    mode: 'both',
    joinsOpen: true,
    qrPaused: false,
    roundEntryPolicy: 'next',
    revision: 0,
    nextParticipantOrder: 2,
    nextSequence: 0,
    hostTokenHash: 'private-host',
    chatIds: ['private-chat'],
    donationIds: ['private-donation'],
    pendingSyncRequests: [],
    participants: [
      { participantId: 'guest', displayName: 'A', joinedAt: 10, order: 0, resumeTokenHash: 'private-resume' },
      {
        participantId: 'viewer',
        displayName: 'B',
        joinedAt: 11,
        order: 1,
        source: 'twitch',
        marbles: 2,
        identity: 'private-acct',
        chatJoined: true,
      },
    ],
  };
}
function schedule(participants = ['A', 'B*2']) {
  return {
    type: 'host.schedule',
    requestId: 'schedule',
    replay: {
      version: 1,
      seed: 'round',
      mapIndex: 0,
      skillsEnabled: false,
      participants,
      winnerRange: { start: 0, end: 0 },
    },
    playback: { speed: 1, fastForward: false },
  };
}
const suffix = () => 'test';
function legacySchedule(draft) {
  const decision = applyRoundCommand(draft, schedule(), 100, suffix);
  draft.scheduledRound.status = 'scheduled';
  return { ...decision, round: draft.scheduledRound };
}

test('host preparations freeze the replay roster and refuse late or mismatched authorizations without changing state', () => {
  const draft = room();
  assert.equal(applyRosterCommand(draft, { type: 'host.prepare', requestId: 'p' }, 100).type, 'save');
  draft.participants.push({
    participantId: 'guest2',
    displayName: 'C',
    order: 2,
    joinedAt: 150,
    resumeTokenHash: 'private-resume2',
  });
  const before = structuredClone(draft);
  for (const [command, now, expected] of [
    [schedule(), 160, 'preparation_expired'],
    [{ ...schedule(), preparationId: 'p' }, draft.preparation.expiresAt, 'preparation_expired'],
    [{ ...schedule(['A', 'B*2', 'C']), preparationId: 'p' }, 160, 'roster_mismatch'],
  ]) {
    const result = applyRoundCommand(draft, command, now, () => assert.fail('consumed entropy on rejection'));
    assert.equal(result.code, expected);
    assert.deepEqual(draft, before);
  }
  const changed = applyRoundCommand(draft, { ...schedule(), preparationId: 'p' }, 160, suffix);
  assert.equal(changed.type, 'scheduled');
  assert.deepEqual(changed.round.replay.participants, ['A', 'B*2']);
  assert.equal(draft.nextSequence, 1);
  assert.equal(draft.preparation, undefined);
  assert.equal(changed.round.startAt, 160 + SHARED_ROOM_START_LEAD_MS);
  assert.equal(changed.round.playbackEffectiveAt, changed.round.startAt);
  assert.equal(changed.round.status, 'scheduled');
  assert.equal(draft.scheduledRound.status, 'running');
  assert.equal(advanceScheduledRound(draft, changed.round.startAt, true), null);
});

test('deadline and host availability select exactly one start or cancellation', () => {
  for (const connected of [true, false])
    for (const grace of [false, true])
      for (const offset of [-1, 0, 1]) {
        const draft = room();
        const { round } = legacySchedule(draft);
        const now = round.startAt + offset;
        if (grace) draft.hostDisconnectCheckAt = now;
        const outcome = advanceScheduledRound(draft, now, connected);
        const expected = !connected && (grace || offset >= 0) ? 'cancelled' : offset >= 0 ? 'started' : undefined;
        assert.equal(outcome?.type, expected);
        if (expected) {
          assert.equal(draft.hostDisconnectCheckAt, undefined);
          assert.equal(advanceScheduledRound(draft, now + 1000, !connected), null);
        } else assert.equal(round.status, 'scheduled');
      }
});

test('result, playback and cancellation retries preserve the first terminal outcome', () => {
  for (const terminal of ['host.cancel', 'host.result']) {
    const draft = room();
    const { round } = legacySchedule(draft);
    const send = (command, now = round.startAt + 100) =>
      applyRoundCommand(draft, { roundId: round.roundId, ...command }, now, suffix);
    assert.equal(send({ type: 'host.result', winners: ['B'] }).code, 'round_not_running');
    const control = { type: 'host.playback-control', playback: { speed: 2 } };
    assert.equal(send(control, 100).type, 'playback');
    assert.equal(round.playbackEffectiveAt, Math.max(round.startAt, 100 + SHARED_ROOM_CONTROL_LEAD_MS));
    assert.equal(send(control).type, 'ignore');
    assert.equal(round.playbackSequence, 1);
    assert.equal(advanceScheduledRound(draft, round.startAt, true).type, 'started');
    assert.equal(send({ type: terminal, winners: ['A'] }).type, terminal === 'host.cancel' ? 'cancelled' : 'finished');
    const final = structuredClone(draft);
    assert.equal(send({ type: terminal, winners: ['B'] }).type, 'resync');
    assert.equal(send(control).code, 'round_not_active');
    assert.equal(send({ type: 'host.cancel', roundId: 'old' }).code, 'round_not_found');
    const conflicting = terminal === 'host.cancel' ? { type: 'host.result', winners: ['B'] } : { type: 'host.cancel' };
    assert.equal(send(conflicting).type, 'error');
    assert.deepEqual(draft, final);
  }
});

test('public room projections always round-trip without private fields or writable roster aliases', () => {
  const draft = room();
  applyRosterCommand(draft, { type: 'host.prepare', requestId: 'p' }, 100);
  draft.participants.reverse();
  const snapshot = roomSnapshot(draft);
  assert.deepEqual(snapshot.preparation, { id: 'p' });
  const delta = rosterUpdate(draft, draft.participants);
  for (const message of [{ type: 'snapshot', snapshot }, delta]) {
    assert.doesNotMatch(JSON.stringify(message), /private-|chatJoined|resumeTokenHash|identity|hostTokenHash/);
    assert.deepEqual(parseRoomServerMessage(message), message);
  }
  assert.deepEqual(
    delta.members.map((m) => m.order),
    [0, 1]
  );
  snapshot.participants[0].displayName = 'changed';
  assert.equal(draft.participants[1].displayName, 'A');
  assert.equal(delta.members[0].displayName, 'A');
});

test('sync samples respect the original owner, round, finite deadline and clock skew boundaries', () => {
  const { enqueueSync, checkSyncSample } = load('src/room/server/sync.ts');
  const state = room();
  const { round } = applyRoundCommand(state, schedule(), 100, suffix);
  advanceScheduledRound(state, round.startAt, true);
  const request = { type: 'guest.sync-request', requestId: 'unique', roundId: round.roundId };
  const now = round.startAt + 10000;
  const enqueue = (id, req = request) => enqueueSync(state.pendingSyncRequests, id, req, now);
  assert.equal(enqueue('guest'), 'accepted');
  assert.equal(enqueue('guest'), 'duplicate');
  assert.equal(enqueue('other'), 'timeout');
  assert.equal(enqueue('guest', { ...request, requestId: 'other' }), 'timeout');
  assert.equal(state.pendingSyncRequests.length, 1);
  const [pending] = state.pendingSyncRequests;
  const sample = (sampledAt, at = now, roundId = round.roundId) =>
    checkSyncSample(state, pending, { roundId, sampledAt }, at);
  assert.equal(sample(now + 2000).type, 'deliver');
  assert.equal(sample(now + 2001).reason, 'invalid_sample');
  assert.equal(sample(now - 2000).type, 'deliver');
  assert.equal(sample(now - 2001).reason, 'invalid_sample');
  assert.equal(sample(now, now + 5000).type, 'deliver');
  assert.equal(sample(now, now + 5001).reason, 'invalid_sample');
  assert.equal(sample(now, now, 'old').reason, 'round_not_running');
  assert.equal(sample(now, pending.expiresAt).reason, 'timeout');
  state.participants = [];
  assert.equal(sample(now).type, 'departed');
});
