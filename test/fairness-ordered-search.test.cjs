const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { findEligibleSeed } = load('src/fairness/orderedSearch.ts');
const { createEligibilityCheck } = load('src/fairness/eligibility.ts');
const { mapMarbleIdsToEntries } = load('src/fairnessCoordinator.ts');
const { stages } = load('src/data/maps.ts');
const { createSeededRandom } = load('src/utils/random.ts');

const rows = Array.from({ length: 40 }, (_, i) => ({ entryId: `entry-${i}`, count: (i % 4) + 1 }));
const context = {
  request: { stage: stages[0], winnerRange: { start: 1, end: 1 }, skillsEnabled: true },
  participants: [],
  syncedInputs: rows,
  totalCount: 100,
  eligibleEntryIds: rows.filter((_, i) => i % 3 === 0).map((row) => row.entryId),
  key: 'key',
  generation: 10,
  planId: 'plan',
  budget: 17,
};

test('reused scratch buffers agree with the full permutation at every winning rank', () => {
  const random = createSeededRandom('varying ranks');
  for (let rank = 0; rank < 100; rank++) {
    const evaluate = createEligibilityCheck({ ...context, request: { winnerRange: { start: rank, end: rank } } });
    for (let sample = 0; sample < 12; sample++) {
      const seed = `draw-${rank}-${sample}`;
      const ids = Array.from({ length: 100 }, (_, i) => i);
      for (let i = 0; i <= rank; i++) {
        const other = i + Math.floor(random.next() * (ids.length - i));
        [ids[i], ids[other]] = [ids[other], ids[i]];
      }
      ids.length = rank + 1;
      const assignments = mapMarbleIdsToEntries(seed, rows);
      const labels = ids.map((id) => assignments.get(id));
      const expected = context.eligibleEntryIds.includes(labels[rank])
        ? { seed, winnerEntryIds: labels, winnerMarbleIds: ids }
        : null;
      assert.deepEqual(evaluate(seed, ids), expected);
    }
  }
});

function resultFor(seed, eligible) {
  const assignments = Array.from(mapMarbleIdsToEntries(seed, rows));
  const winner = assignments.find(([, label]) => context.eligibleEntryIds.includes(label) === eligible)[0];
  return [(winner + 1) % context.totalCount, winner];
}

function drive(pool, serial, signal = new AbortController().signal) {
  let issued = 0;
  const commits = [];
  const promise = findEligibleSeed(context, {
    signal,
    pool,
    serial,
    nextSeed: () => issued++,
    stepLimit: 12,
    disablePool() {},
    diagnostic(phase, details) {
      if (phase === 'search.attempt.commit') commits.push(details.seed);
    },
  });
  return { promise, commits, issued: () => issued };
}

test('fallback reuses issued seeds and the original total budget even if another worker never acknowledges', async () => {
  const retry = [];
  const pool = {
    concurrency: 3,
    async run({ seed }) {
      if (seed === 0) return new Promise(() => {});
      if (seed === 1) throw Object.assign(new Error('lost worker'), { name: 'WorkerPoolUnavailableError' });
      return resultFor(seed, false);
    },
  };
  const run = drive(pool, async ({ seed }) => {
    retry.push(seed);
    return resultFor(seed, false);
  });
  await assert.rejects(run.promise, /within 17 attempts/);
  assert.equal(run.issued(), 17);
  assert.deepEqual(
    run.commits,
    Array.from({ length: 17 }, (_, i) => i)
  );
  assert.deepEqual(retry.slice(0, 2), [0, 1]);
});

test('a superseded worker configuration can be abandoned before its acknowledgement', async () => {
  const controller = new AbortController();
  const pool = {
    concurrency: 2,
    configurePlan: () => new Promise(() => {}),
    runPlan() {
      assert.fail('cancelled configuration must not dispatch');
    },
  };
  const run = drive(pool, () => assert.fail('unexpected fallback'), controller.signal);
  controller.abort();
  await assert.rejects(run.promise, { name: 'FairnessCancelledError' });
  assert.equal(run.issued(), 0);
});

test('a workers-only retry error consumes one attempt without forcing serial execution', async () => {
  const pool = {
    concurrency: 2,
    async run({ seed }) {
      if (seed === 0) throw new Error('simulation failure');
      return resultFor(seed, seed >= 4);
    },
  };
  const run = drive(pool, () => assert.fail('unexpected fallback'));
  assert.equal((await run.promise).seed, 4);
  assert.deepEqual(run.commits, [1, 2, 3, 4]);
  assert.ok(run.issued() <= 6);
});

test('a synchronous cancellation during worker configuration cannot lose its wake-up', async (t) => {
  const controller = new AbortController();
  const pool = {
    concurrency: 2,
    configurePlan() {
      controller.abort();
      return new Promise(() => {});
    },
    runPlan() {
      assert.fail('cancelled plan was dispatched');
    },
  };
  const run = drive(pool, () => assert.fail('unexpected fallback'), controller.signal);
  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('worker configuration did not detach')), 500);
    t.after(() => clearTimeout(timer));
  });
  await assert.rejects(Promise.race([run.promise, timeout]), { name: 'FairnessCancelledError' });
  assert.equal(run.issued(), 0);
});
