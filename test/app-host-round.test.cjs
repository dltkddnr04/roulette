const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { HostRound } = loadTypeScriptModule('src/app/hostRound.ts');

const replay = {
  version: 1,
  rulesetVersion: 2,
  seed: 23,
  mapIndex: 1,
  skillsEnabled: false,
  winnerRange: { start: 0, end: 0 },
  participants: ['A', 'B'],
};
const prepared = { token: 'token-1', replay };
const scheduled = { roundId: 'round-1', status: 'scheduled', replay };
const running = { ...scheduled, status: 'running' };
const snapshot = { participants: ['A', 'B'], preparation: { id: 'lock-1' } };

function harness() {
  const trace = [];
  const client = {
    role: 'host',
    prepareRoster: async () => snapshot,
    scheduleRound: async (replay, playback, id) => {
      trace.push(['schedule', replay.seed, playback.speed, id]);
      return scheduled;
    },
    releaseRoster: (id) => trace.push(['release', id]),
    cancelRound: (id) => trace.push(['cancel', id]),
  };
  const game = {
    prepareRoundForSharedStart: async () => prepared,
    getPlaybackState: () => ({ speed: 2 }),
    cancelPreparedRound: async (token) => {
      trace.push(['cancelPrepared', token]);
      return true;
    },
    activatePreparedRound: (token) => {
      trace.push(['activate', token]);
      return true;
    },
  };
  const host = new HostRound(game, {
    preparing: (value) => trace.push(['preparing', value]),
    scheduled: (value) => trace.push(['scheduled', value.roundId]),
    error: (message) => trace.push(['error', message]),
  });
  const start = () => host.start(client, (roster) => trace.push(['apply', roster.preparation.id]));
  return { game, host, client, trace, start };
}

test('one roster lock prepares one local world and the host activates it at most once', async () => {
  const { host, client, start, trace } = harness();
  await Promise.all([start(), start()]);
  assert.equal(host.preparing, true);
  host.activate({ ...client }, running);
  host.activate(client, { ...running, roundId: 'earlier' });
  host.activate(client, { ...running, replay: { ...replay, seed: 44 } });
  assert.equal(host.preparing, true);
  host.activate(client, scheduled);
  host.reconcile(client, running);
  assert.equal(host.isActive(client, scheduled.roundId), true);
  assert.equal(host.isActive({ ...client }, scheduled.roundId), false);
  assert.deepEqual(trace, [
    ['preparing', true],
    ['apply', 'lock-1'],
    ['schedule', 23, 2, 'lock-1'],
    ['scheduled', 'round-1'],
    ['preparing', false],
    ['activate', 'token-1'],
  ]);
});

test('host cancellation during roster preparation releases the late lock without building a world', async () => {
  const { host, start, trace } = harness();
  const request = start();
  host.cancel('stopped');
  await request;
  assert.deepEqual(trace, [
    ['preparing', true],
    ['preparing', false],
    ['release', 'lock-1'],
  ]);
});

test('stopping during physics preparation discards its late token and releases its own roster', async () => {
  const { game, host, start, trace } = harness();
  const preparedLate = Promise.withResolvers();
  game.prepareRoundForSharedStart = () => preparedLate.promise;
  const pending = start();
  await Promise.resolve();
  host.cancel('stopped');
  preparedLate.resolve(prepared);
  await pending;
  assert.deepEqual(trace.slice(-3), [
    ['preparing', false],
    ['cancelPrepared', 'token-1'],
    ['release', 'lock-1'],
  ]);
  assert.ok(!trace.some(([kind]) => kind === 'schedule'));
});

test('a late scheduling reply cancels just its server round and never cancels a newer token', async () => {
  const { client, game, host, start, trace } = harness();
  const ack = Promise.withResolvers();
  const sent = Promise.withResolvers();
  client.scheduleRound = () => {
    sent.resolve();
    return ack.promise;
  };
  const first = start();
  await sent.promise;
  await host.cancel('stopped');
  const next = { ...scheduled, roundId: 'round-2' };
  client.scheduleRound = async () => next;
  game.prepareRoundForSharedStart = async () => ({ ...prepared, token: 'token-2' });
  await start();
  ack.resolve(scheduled);
  await first;
  host.activate(client, next);
  assert.deepEqual(
    trace.filter(([kind]) => ['cancel', 'cancelPrepared', 'activate'].includes(kind)),
    [
      ['cancelPrepared', 'token-1'],
      ['cancel', 'round-1'],
      ['activate', 'token-2'],
    ]
  );
});

test('a running snapshot that overtakes the acknowledgement never rolls back an active draw', async () => {
  const { client, host, start, trace } = harness();
  client.scheduleRound = async () => {
    host.reconcile(client, running);
    return scheduled;
  };
  await start();
  assert.equal(host.isActive(client, running.roundId), true);
  assert.deepEqual(trace.slice(-2), [
    ['preparing', false],
    ['activate', 'token-1'],
  ]);
});

test('scheduling failure terminalizes the claim and reports the error and releases the lock', async () => {
  const { client, host, start, trace } = harness();
  client.scheduleRound = async () => {
    throw new Error('server busy');
  };
  await start();
  assert.equal(host.preparing, false);
  assert.deepEqual(trace.slice(-4), [
    ['preparing', false],
    ['cancelPrepared', 'token-1'],
    ['error', 'server busy'],
    ['release', 'lock-1'],
  ]);
});

test('an activation failure cancels the server round and token, and an orphan is reconciled after reload', async () => {
  const { client, host, game, start, trace } = harness();
  game.activatePreparedRound = () => false;
  await start();
  host.activate(client, scheduled);
  assert.equal(host.preparing, false);
  assert.equal(host.isActive(client, scheduled.roundId), false);
  assert.equal(trace.filter(([kind]) => kind === 'cancelPrepared').length, 1);
  host.reconcile(client, { ...running, roundId: 'orphan' });
  assert.deepEqual(
    trace.filter(([kind]) => kind === 'cancel'),
    [
      ['cancel', 'round-1'],
      ['cancel', 'orphan'],
    ]
  );
});
