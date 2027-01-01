const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { RoundHistory } = load('src/roulette/roundHistory.ts');

function setup() {
  const calls = [];
  const preparation = Promise.withResolvers();
  const history = new RoundHistory({
    prepareUnconstrainedDraw: () => preparation.promise,
    async cancelDraw(...args) {
      calls.push(['cancel', ...args]);
    },
    async confirmDraw(...args) {
      calls.push(['confirm', ...args]);
      return { confirmed: true };
    },
  });
  return { history, calls, preparation };
}

function strictDraw() {
  return {
    drawId: 'strict',
    operationToken: 49,
    expectedWinnerEntryIds: ['X', 'Y'],
    expectedWinnerParticipantIds: ['a', 'b'],
    expectedWinnerMarbleIds: [42, 9],
  };
}

test('an ordinary finish owns its write while the next race starts, even before the first draw ID arrives', async () => {
  const { history, calls, preparation } = setup();
  history.beginOrdinary(7, {});
  assert.equal(history.cancel('fairness off', false), null);
  const ids = [9, 11];
  const recording = history.finish(7, ids);
  ids[0] = 42;
  assert.equal(history.cancel('reset'), null);
  assert.equal(history.finish(7, [42]), null);
  history.beginFair(8, strictDraw());
  const writes = history.drain();
  assert.ok(writes);
  preparation.resolve({ drawId: 'first' });
  await writes;
  assert.equal(history.drain(), null);
  assert.equal((await recording).confirmed, true);
  assert.equal(history.fairGeneration, 8);
  assert.deepEqual(calls, [['confirm', 'first', [9, 11], null]]);
  await history.cancel('new reset');
  assert.deepEqual(calls[1], ['cancel', 'strict', 'new reset']);
});

test('only the active generation can finish and the verified rank is detached from the search prefix', async () => {
  const { history, calls } = setup();
  const draw = strictDraw();
  history.beginFair(3, draw);
  draw.expectedWinnerMarbleIds[1] = 42;
  assert.equal(history.finish(2, [9]), null);
  assert.equal(history.fairGeneration, 3);
  const recording = history.finish(3, [9]);
  assert.equal(history.fairGeneration, undefined);
  assert.equal(history.cancel('too late'), null);
  assert.equal(history.finish(3, [9]), null);
  assert.equal((await recording).confirmed, true);
  assert.deepEqual(calls, [['confirm', 'strict', [9], 49, ['b'], [9], ['Y']]]);
});

for (const fair of [false, true]) {
  test(`a mid-race cancellation settles exactly once, including deferred draws (fair=${fair})`, async () => {
    const { history, calls, preparation } = setup();
    if (fair) history.beginFair(1, strictDraw());
    else history.beginOrdinary(1, {});
    const writing = history.cancel('replaced');
    assert.equal(history.finish(1, [9]), null);
    assert.equal(history.cancel('reset'), null);
    preparation.resolve({ drawId: 'ordinary' });
    await writing;
    assert.deepEqual(calls, [['cancel', fair ? 'strict' : 'ordinary', 'replaced']]);
  });
}

test('a storage failure cannot hang an ordinary race or leave an unhandled promise', async () => {
  const { history, calls, preparation } = setup();
  history.beginOrdinary(1, {});
  const recording = history.finish(1, [2]);
  preparation.reject(new Error('IDB unavailable'));
  assert.equal(await recording, null);
  assert.deepEqual(calls, []);
  assert.equal(history.drain(), null);
});
