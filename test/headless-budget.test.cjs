const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');

// A virtual slow device. Regardless of presentation delay the original
// candidate limit is in eight-tick advances, including a partially won one.
function setup(t, cost, controller) {
  const original = globalThis.document;
  globalThis.document = {};
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  let clock = 0;
  let tick = 0;
  let released = 0;
  let last = 0;
  const slices = [];
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'setTimeout', (callback) => {
    slices.push(tick - last);
    last = tick;
    controller?.abort();
    queueMicrotask(callback);
  });
  class TestWorld {
    async init() {}
    loadStage() {}
    setSkillsEnabled() {}
    replaceMarbles() {}
    start() {}
    dispose() {
      released++;
    }
    advance(ms, _speed, _fast, callbacks) {
      return this.advanceExactSteps(ms / 10, callbacks);
    }
    advanceExactSteps(count, callbacks) {
      for (let i = 0; i < count; i++) {
        clock += cost;
        tick++;
        if (tick === 3 || tick === 11) callbacks.onFinish({ id: tick });
        callbacks.onStepComplete();
      }
      return count;
    }
  }
  const { simulateHeadlessRace } = load('src/headlessSimulation.ts', {
    './raceSimulation': { RaceSimulation: TestWorld, FIXED_PHYSICS_INTERVAL: 10, MAX_PHYSICS_STEPS_PER_FRAME: 8 },
  });
  return {
    run: (targetRank, stepLimit) =>
      simulateHeadlessRace({ seed: 0, totalCount: 1000, targetRank }, { stepLimit, signal: controller?.signal }),
    stats: () => ({ tick, released, slices }),
  };
}

for (const [rank, advances, ids] of [
  [0, 1, [3]],
  [1, 2, [3, 11]],
]) {
  for (const cost of [0, 5]) {
    test(`serial timing cannot change rank ${rank} or advance accounting (${cost}ms per tick)`, async (t) => {
      const { run, stats } = setup(t, cost);
      assert.deepEqual(await run(rank, advances), { steps: advances * 8, finishedMarbleIds: ids });
      assert.equal(stats().released, 1);
      if (cost > 0) assert.ok(stats().slices.length >= advances);
    });
  }
}

test('a dense serial draw yields for cancellation before the end of its first slow batch', async (t) => {
  const { run, stats } = setup(t, 5, new AbortController());
  await assert.rejects(run(2, 100), { name: 'HeadlessSimulationCancelledError' });
  assert.ok(stats().tick > 0 && stats().tick < 8);
  assert.equal(stats().released, 1);
});

test('yields never increase the eligibility search budget', async (t) => {
  const { run, stats } = setup(t, 5);
  await assert.rejects(run(1, 1), /did not reach/);
  assert.equal(stats().tick, 8);
  assert.equal(stats().released, 1);
});
