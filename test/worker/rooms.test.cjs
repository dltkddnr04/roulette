const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { runtime, site } = require('./runtime.cjs');

const playback = { speed: 1, fastForward: false };

async function until(read, description) {
  const end = Date.now() + 8000;
  do {
    const value = read();
    if (value) return value;
    await delay(10);
  } while (Date.now() < end);
  assert.fail(`Timeout waiting for ${description}`);
}

async function createRoom(mf, clients, mode = 'sharing') {
  const response = await mf.dispatchFetch(`${site}/api/rooms?mode=${mode}`, { method: 'POST' });
  assert.equal(response.status, 200);
  const { roomCode, hostToken, protocolVersion } = await response.json();
  const url = `${site}/api/rooms/${roomCode}/ws`;
  async function socket() {
    const response = await mf.dispatchFetch(url, { headers: { Upgrade: 'websocket', Origin: site } });
    const ws = response.webSocket;
    assert.ok(ws);
    clients.push(ws);
    const messages = [];
    let closed = false;
    ws.addEventListener('message', (event) => messages.push(JSON.parse(event.data)));
    ws.addEventListener('close', () => {
      closed = true;
    });
    ws.accept();
    const send = (value) => ws.send(JSON.stringify(value));
    const wait = (predicate, from = 0, description = 'message') =>
      until(() => messages.slice(from).find(predicate), description);
    const type = (name, from = 0) => wait((m) => m.type === name, from, name);
    const error = (code, from = 0) => wait((m) => m.type === 'error' && m.code === code, from, code);
    const hello = (fields) => send({ type: 'hello', protocolVersion, ...fields });
    return {
      ws,
      messages,
      send,
      wait,
      type,
      error,
      hello,
      get closed() {
        return closed;
      },
    };
  }
  async function host() {
    const peer = await socket();
    peer.hello({ role: 'host', hostToken, supportsPhysicsTickCatchUp: true });
    await peer.type('snapshot');
    return peer;
  }
  async function guest(displayName) {
    const peer = await socket();
    peer.hello({ role: 'guest', displayName, supportsPhysicsTickCatchUp: true });
    const joined = await peer.type('joined');
    return { ...peer, joined };
  }
  return { socket, host, guest };
}

test('workerd room sessions enforce admission, ordering and recovery', { timeout: 40000 }, async (t) => {
  const mf = runtime();
  const clients = [];
  t.after(async () => {
    for (const ws of clients) {
      try {
        ws.close();
      } catch {}
    }
    await mf.dispose();
  });

  await t.test('concurrent normalized joins, malformed messages and role boundaries', async () => {
    const room = await createRoom(mf, clients, 'both');
    const host = await room.host();
    const [a, b] = await Promise.all([room.socket(), room.socket()]);
    a.hello({ role: 'guest', displayName: 'Ａlice' });
    b.hello({ role: 'guest', displayName: 'alice' });
    const outcomes = await Promise.all([
      a.wait((m) => m.type === 'joined' || m.type === 'error'),
      b.wait((m) => m.type === 'joined' || m.type === 'error'),
    ]);
    assert.deepEqual(outcomes.map((m) => m.type).sort(), ['error', 'joined']);
    assert.equal(outcomes.find((m) => m.type === 'error').code, 'name_duplicate');
    const guest = outcomes[0].type === 'joined' ? a : b;
    const joined = outcomes.find((m) => m.type === 'joined');
    assert.equal(joined.snapshot.participants.length, 1);
    const delta = await host.type('roster.update');
    assert.equal(delta.people, 1);
    assert.equal(delta.members[0].participantId, joined.participantId);

    const index = guest.messages.length;
    guest.ws.send('{');
    await guest.error('invalid_message', index);
    guest.send({ type: 'host.close' });
    await guest.error('not_authenticated', index);
    guest.send({ type: 'host.prepare', requestId: 'forbidden' });
    const denied = await guest.wait((m) => m.code === 'not_authenticated' && m.requestId === 'forbidden', index);
    assert.equal(denied.requestId, 'forbidden');

    const before = host.messages.length;
    host.send({ type: 'host.roster', action: 'clear-all', expectedRevision: 0 });
    await host.error('stale_roster', before);
    const current = await host.type('snapshot', before);
    assert.equal(current.snapshot.participants.length, 1);
    assert.equal(current.snapshot.revision, joined.snapshot.revision);

    const resumed = await room.socket();
    resumed.hello({ role: 'guest', participantId: joined.participantId, resumeToken: joined.resumeToken });
    const resumedJoin = await resumed.type('joined');
    assert.equal(resumedJoin.participantId, joined.participantId);
    await until(() => guest.closed, 'old guest socket replacement');
    const clearedAt = host.messages.length;
    host.send({ type: 'host.roster', action: 'clear-all', expectedRevision: resumedJoin.snapshot.revision });
    const cleared = await host.type('snapshot', clearedAt);
    assert.equal(cleared.snapshot.participants.length, 0);
    await resumed.error('roster_cleared');
    const invalidResume = await room.socket();
    invalidResume.hello({ role: 'guest', participantId: joined.participantId, resumeToken: joined.resumeToken });
    await invalidResume.error('roster_cleared');
  });

  await t.test('prepared rounds, stale commands, duplicate results and host recovery', async () => {
    const room = await createRoom(mf, clients);
    let host = await room.host();
    const guest = await room.guest('Bob');
    const initial = host.messages.length;
    host.send({ type: 'host.roster', action: 'pause' });
    await host.wait((m) => m.type === 'snapshot' && m.snapshot.roundEntryPolicy === 'pause', initial);
    const prepAt = host.messages.length;
    host.send({ type: 'host.prepare', requestId: 'prep' });
    const prepared = await host.wait((m) => m.type === 'snapshot' && m.snapshot.preparation?.id === 'prep', prepAt);
    assert.equal(prepared.snapshot.participants[0].displayName, 'Bob');

    const blocked = await room.socket();
    blocked.hello({ role: 'guest', displayName: 'Late' });
    await blocked.error('joins_paused');
    const replay = {
      version: 1,
      seed: 'seed',
      mapIndex: 0,
      participants: ['Bob'],
      winnerRange: { start: 0, end: 0 },
      skillsEnabled: true,
    };
    host.send({
      type: 'host.schedule',
      requestId: 'bad',
      preparationId: 'prep',
      replay: { ...replay, participants: ['Other'] },
      playback,
    });
    await host.error('roster_mismatch', prepAt);
    const scheduleAt = host.messages.length;
    host.send({ type: 'host.schedule', requestId: 'schedule', preparationId: 'prep', replay, playback });
    const scheduled = await host.type('round.scheduled', scheduleAt);
    const roundId = scheduled.round.roundId;
    assert.equal(scheduled.round.status, 'scheduled');
    assert.equal(scheduled.round.startAt, scheduled.round.playbackEffectiveAt);
    await guest.type('round.scheduled');
    assert.equal((await host.type('round.started', scheduleAt)).round.status, 'running');
    host.send({ type: 'host.schedule', requestId: 'duplicate', preparationId: 'prep', replay, playback });
    await host.error('round_active', scheduleAt);
    host.send({ type: 'host.result', requestId: 'stale-result', roundId: 'stale', winners: ['Bob'] });
    await host.error('round_not_found', scheduleAt);
    host.send({ type: 'host.cancel', roundId: 'stale' });
    await host.error('round_not_found', scheduleAt);

    await guest.type('round.started');
    const syncAt = host.messages.length;
    const guestAt = guest.messages.length;
    guest.send({ type: 'guest.sync-request', requestId: 'sync-1', roundId });
    const sync = await host.type('round.sync-request', syncAt);
    assert.equal(sync.participantId, guest.joined.participantId);
    guest.send({ type: 'guest.sync-request', requestId: 'sync-2', roundId });
    const duplicate = await guest.type('round.catchup-failed', guestAt);
    assert.equal(duplicate.reason, 'timeout');
    host.send({
      type: 'host.sync-response',
      requestId: 'sync-1',
      roundId,
      physicsTick: 42,
      sampledAt: Date.now(),
      playback,
      playbackSequence: 0,
    });
    const catchup = await guest.type('round.catchup', guestAt);
    assert.equal(catchup.physicsTick, 42);

    const pendingAt = host.messages.length;
    guest.send({ type: 'guest.sync-request', requestId: 'sync-3', roundId });
    await host.type('round.sync-request', pendingAt);
    const failedAt = guest.messages.length;
    host.ws.close();
    const failure = await guest.type('round.catchup-failed', failedAt);
    assert.equal(failure.reason, 'host_unavailable');
    host = await room.host();
    assert.equal(host.messages[0].snapshot.scheduledRound.roundId, roundId);
    const resultAt = guest.messages.length;
    host.send({ type: 'host.result', roundId, winners: ['Bob'] });
    const result = await guest.type('round.result', resultAt);
    assert.deepEqual(result.result.winners, ['Bob']);
    const duplicateAt = host.messages.length;
    host.send({ type: 'host.result', roundId, winners: ['Bob'] });
    const confirmation = await host.type('snapshot', duplicateAt);
    assert.equal(confirmation.snapshot.lastResult.roundId, roundId);
    host.send({ type: 'host.playback-control', roundId, playback: { speed: 2 } });
    await host.error('round_not_active', duplicateAt);
    assert.equal(guest.messages.slice(resultAt).filter((m) => m.type === 'round.result').length, 1);
  });
  await t.test('a replaced guest and a replaced host never strand a live catch-up', async () => {
    const room = await createRoom(mf, clients);
    const host = await room.host();
    const original = await room.guest('Alex');
    const replay = {
      version: 1,
      seed: 'join',
      mapIndex: 0,
      participants: ['Alex'],
      winnerRange: { start: 0, end: 0 },
      skillsEnabled: true,
    };
    host.send({ type: 'host.schedule', requestId: 'schedule', replay, playback });
    const { roundId } = (await host.type('round.scheduled')).round;
    await original.type('round.started');
    const request = (peer, requestId) => peer.send({ type: 'guest.sync-request', requestId, roundId });
    const answer = (peer, requestId, physicsTick) =>
      peer.send({
        type: 'host.sync-response',
        requestId,
        roundId,
        physicsTick,
        sampledAt: Date.now(),
        playback,
        playbackSequence: 0,
      });
    request(original, 'first');
    await host.type('round.sync-request');
    const current = await room.socket();
    const { participantId, resumeToken } = original.joined;
    current.hello({ role: 'guest', participantId, resumeToken, supportsPhysicsTickCatchUp: true });
    await current.type('joined');
    const resumeAt = host.messages.length;
    request(current, 'second');
    assert.equal((await host.type('round.sync-request', resumeAt)).requestId, 'second');
    answer(host, 'first', 12);
    const replacement = await room.host();
    const retired = await current.type('round.catchup-failed');
    assert.equal(retired.requestId, 'second');
    assert.equal(retired.reason, 'host_unavailable');
    request(current, 'third');
    assert.equal((await replacement.type('round.sync-request')).requestId, 'third');
    answer(replacement, 'third', 34);
    const frame = await current.type('round.catchup');
    assert.equal(frame.requestId, 'third');
    assert.equal(frame.physicsTick, 34);
    assert.equal(current.messages.filter((m) => m.type === 'round.catchup').length, 1);
    await until(() => host.closed, 'old host socket replacement');
  });
});
