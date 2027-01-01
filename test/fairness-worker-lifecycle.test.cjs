const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { FairnessWorkerPool } = loadTypeScriptModule('src/fairnessWorkerPool.ts');

const plan = {
  planId: 'plan',
  stage: {},
  participants: [],
  totalCount: 0,
  spawnPositions: [],
  skillsEnabled: true,
  targetRank: 0,
};
const tick = () => new Promise(setImmediate);

function setup(t) {
  const workers = [];
  const scheduled = new Map();
  let next = 0;
  class FakeWorker {
    constructor() {
      this.messages = [];
      this.terminated = 0;
      workers.push(this);
    }
    postMessage(message) {
      this.messages.push(message);
    }
    terminate() {
      this.terminated++;
    }
    emit(data) {
      this.onmessage?.({ data });
    }
  }
  const previousWorker = globalThis.Worker;
  const previousIdle = globalThis.requestIdleCallback;
  const previousCancel = globalThis.cancelIdleCallback;
  globalThis.Worker = FakeWorker;
  globalThis.requestIdleCallback = (fn, options) => {
    const id = ++next;
    scheduled.set(id, { fn, options });
    return id;
  };
  globalThis.cancelIdleCallback = (id) => scheduled.delete(id);
  t.after(() => {
    if (previousWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = previousWorker;
    if (previousIdle === undefined) delete globalThis.requestIdleCallback;
    else globalThis.requestIdleCallback = previousIdle;
    if (previousCancel === undefined) delete globalThis.cancelIdleCallback;
    else globalThis.cancelIdleCallback = previousCancel;
  });
  const pool = new FairnessWorkerPool();
  pool.concurrency = 1;
  return { pool, workers, scheduled };
}

test('startup failure settles readiness, configuration and queued runs', async (t) => {
  const { pool, workers } = setup(t);
  const outcomes = Promise.allSettled([
    pool.warmUp(),
    pool.configurePlan(plan),
    pool.run({}, { stepLimit: 1 }),
    pool.waitForReadyConcurrency(1),
  ]);
  workers[0].emit({ type: 'initError', message: 'WASM failed' });
  const results = await outcomes;
  assert.ok(results.every((result) => result.status === 'rejected' && /WASM failed/.test(result.reason.message)));
  assert.equal(workers[0].terminated, 1);
  pool.dispose();
  assert.equal(workers[0].terminated, 1);
});

test('dispose settles startup and is idempotent', async (t) => {
  const { pool, workers } = setup(t);
  const outcomes = Promise.allSettled([
    pool.warmUp(),
    pool.configurePlan(plan),
    pool.run({}, { stepLimit: 1 }),
    pool.waitForReadyConcurrency(1),
  ]);
  pool.dispose();
  pool.dispose();
  assert.ok((await outcomes).every((result) => result.status === 'rejected'));
  assert.equal(workers[0].terminated, 1);
  await assert.rejects(pool.warmUp());
  await assert.rejects(pool.run({}, { stepLimit: 1 }));
});

test('dispose settles active, queued and plan configuration work', async (t) => {
  const { pool, workers } = setup(t);
  const warm = pool.warmUp();
  workers[0].emit({ type: 'ready' });
  await warm;
  const active = pool.run({}, { stepLimit: 1 });
  const queued = pool.run({}, { stepLimit: 1 });
  const runs = Promise.allSettled([active, queued]);
  await tick();
  const config = Promise.allSettled([pool.configurePlan(plan)]);
  await tick();
  assert.ok(workers[0].messages.some((message) => message.type === 'run'));
  assert.ok(workers[0].messages.some((message) => message.type === 'configurePlan'));
  pool.dispose();
  assert.ok((await runs).every((result) => result.status === 'rejected'));
  assert.ok((await config).every((result) => result.status === 'rejected'));
  assert.equal(workers[0].terminated, 1);
});

test('aborting a job waiting for plan setup does not dispatch it or block the queue', async (t) => {
  const { pool, workers } = setup(t);
  const configuring = pool.configurePlan(plan);
  workers[0].emit({ type: 'ready' });
  await tick();
  const controller = new AbortController();
  const cancelled = assert.rejects(pool.runPlan('plan', 1, { stepLimit: 1, signal: controller.signal }), {
    name: 'HeadlessSimulationCancelledError',
  });
  await tick();
  controller.abort();
  await cancelled;
  const next = pool.run({}, { stepLimit: 1 });
  workers[0].emit({ type: 'planReady', planId: 'plan' });
  await configuring;
  await tick();
  const runs = workers[0].messages.filter((message) => message.type === 'run');
  assert.equal(runs.length, 1);
  assert.ok(runs[0].request);
  workers[0].emit({ type: 'result', jobId: runs[0].jobId, finishedMarbleIds: [0] });
  assert.deepEqual(await next, [0]);
  pool.dispose();
});

test('disposal cancels scheduled warmup and ignores late messages', async (t) => {
  const { pool, workers, scheduled } = setup(t);
  pool.concurrency = 3;
  const warm = pool.warmUp();
  workers[0].emit({ type: 'ready' });
  await warm;
  const lateMessage = workers[0].onmessage;
  assert.equal(scheduled.size, 1);
  assert.equal(scheduled.values().next().value.options.timeout, 1000);
  pool.dispose();
  assert.equal(scheduled.size, 0);
  lateMessage({ data: { type: 'ready' } });
  assert.equal(workers.length, 1);
});

test('abort while starting settles without waiting for WASM', async (t) => {
  const { pool } = setup(t);
  const controller = new AbortController();
  const run = pool.run({}, { stepLimit: 1, signal: controller.signal });
  const rejected = assert.rejects(run, { name: 'HeadlessSimulationCancelledError' });
  controller.abort();
  await rejected;
  pool.dispose();
});

test('active cancellation waits for worker acknowledgement before reusing the slot', async (t) => {
  const { pool, workers } = setup(t);
  const warm = pool.warmUp();
  workers[0].emit({ type: 'ready' });
  await warm;
  const controller = new AbortController();
  const active = pool.run({}, { stepLimit: 1, signal: controller.signal });
  const rejected = assert.rejects(active, { name: 'HeadlessSimulationCancelledError' });
  await tick();
  const queued = pool.run({}, { stepLimit: 1 });
  await tick();
  const first = workers[0].messages.find((message) => message.type === 'run');
  controller.abort();
  await rejected;
  assert.equal(workers[0].messages.filter((message) => message.type === 'run').length, 1);
  workers[0].emit({ type: 'cancelled', jobId: first.jobId });
  const runs = workers[0].messages.filter((message) => message.type === 'run');
  assert.equal(runs.length, 2);
  workers[0].emit({ type: 'result', jobId: runs[1].jobId, finishedMarbleIds: [1] });
  assert.deepEqual(await queued, [1]);
  pool.dispose();
});

test('drop and replace waits for the old plan acknowledgement', async (t) => {
  const { pool, workers } = setup(t);
  const warm = pool.warmUp();
  workers[0].emit({ type: 'ready' });
  await warm;
  const old = assert.rejects(pool.configurePlan(plan), { name: 'HeadlessSimulationCancelledError' });
  await tick();
  pool.dropPlan(plan.planId);
  const replacement = pool.configurePlan({ ...plan, generation: 2 });
  await tick();
  assert.equal(workers[0].messages.filter((message) => message.type === 'configurePlan').length, 1);
  workers[0].emit({ type: 'planReady', planId: plan.planId });
  await tick();
  assert.equal(workers[0].messages.filter((message) => message.type === 'configurePlan').length, 2);
  workers[0].emit({ type: 'planReady', planId: plan.planId });
  await replacement;
  await old;
  pool.dispose();
});

test('queued seeds cannot silently run against a replacement using the same plan ID', async (t) => {
  const { pool, workers } = setup(t);
  const configured = pool.configurePlan(plan);
  const worker = workers[0];
  worker.emit({ type: 'ready' });
  await tick();
  worker.emit({ type: 'planReady', planId: plan.planId });
  await configured;
  const busy = pool.run({}, { stepLimit: 1 });
  await tick();
  const old = pool.runPlan(plan.planId, 'old', { stepLimit: 1 });
  const result = old.catch((error) => error);
  await tick();
  const replacement = pool.configurePlan({ ...plan, generation: 2 });
  await tick();
  worker.emit({ type: 'planReady', planId: plan.planId });
  await replacement;
  const first = worker.messages.find((message) => message.type === 'run');
  worker.emit({ type: 'result', jobId: first.jobId, finishedMarbleIds: [0] });
  await busy;
  await tick();
  const runs = worker.messages.filter((message) => message.type === 'run');
  pool.dispose();
  assert.equal(runs.length, 1);
  assert.equal((await result).name, 'HeadlessSimulationCancelledError');
});

test('missing control acknowledgements disable the pool without timing out an active simulation', async (t) => {
  const { pool, workers } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warm = pool.warmUp();
  workers[0].emit({ type: 'ready' });
  await warm;
  const controller = new AbortController();
  const job = pool.run({}, { stepLimit: 1, signal: controller.signal });
  const cancelled = assert.rejects(job, { name: 'HeadlessSimulationCancelledError' });
  await tick();
  t.mock.timers.tick(120000);
  assert.equal(workers[0].terminated, 0);
  controller.abort();
  await cancelled;
  const queued = assert.rejects(pool.run({}, { stepLimit: 1 }), { name: 'WorkerPoolUnavailableError' });
  await tick();
  t.mock.timers.tick(30001);
  await queued;
  assert.equal(workers[0].terminated, 1);
});

test('coordinators at the same generation cannot overwrite or drop one another’s worker plan', async (t) => {
  const { buildSearchContext } = loadTypeScriptModule('src/fairness/context.ts');
  const { pool, workers } = setup(t);
  t.after(() => pool.dispose());
  const context = (title) =>
    buildSearchContext(
      {
        stage: { title, spawn: {} },
        mapIndex: 0,
        participantInputs: ['A', 'B'],
        winnerRange: { start: 0, end: 0 },
        skillsEnabled: true,
        currentSeed: 1,
      },
      ['A', 'B'].map((name, i) => ({
        entryId: `entry-${i}`,
        memberIds: [`p${i}`],
        rawInput: name,
        displayName: name,
        weight: 1,
        count: 1,
      })),
      {
        currentEpochId: 'epoch',
        participants: [0, 1].map((i) => ({ id: `p${i}`, active: true, excluded: false, effectiveBalance: i })),
      },
      'default',
      30000,
      1
    );
  const a = context('A');
  const b = context('B');
  assert.equal(a.key, context('A').key);
  const install = async (ctx) => {
    const result = pool.configurePlan({
      ...plan,
      planId: ctx.planId,
      generation: ctx.generation,
      stage: ctx.request.stage,
      participants: ctx.participants,
      totalCount: ctx.totalCount,
    });
    if (!workers[0].messages.length) workers[0].emit({ type: 'ready' });
    await tick();
    workers[0].emit({ type: 'planReady', planId: ctx.planId });
    await result;
  };
  await install(a);
  await install(b);
  pool.dropPlan(b.planId);
  const first = pool.runPlan(a.planId, 23, { stepLimit: 10 });
  const expected = assert.doesNotReject(first);
  await tick();
  const run = workers[0].messages.find((m) => m.type === 'run');
  if (run) workers[0].emit({ type: 'result', jobId: run.jobId, finishedMarbleIds: [0] });
  await expected;
  assert.equal(run.planId, a.planId);
  assert.deepEqual(await first, [0]);
});

test('a worker plan keeps the requested physics rules and detects a rules-only replacement', async (t) => {
  const { pool, workers } = setup(t);
  t.after(() => pool.dispose());
  const install = async (rulesetVersion) => {
    const configured = pool.configurePlan({ ...plan, rulesetVersion });
    const worker = workers[0];
    worker.emit({ type: 'ready' });
    await tick();
    const setups = worker.messages.filter((m) => m.type === 'configurePlan');
    worker.emit({ type: 'planReady', planId: plan.planId });
    await configured;
    assert.equal(setups.at(-1).requestWithoutSeed.rulesetVersion, rulesetVersion);
    return setups.length;
  };
  assert.equal(await install(1), 1);
  assert.equal(await install(1), 1);
  assert.equal(await install(2), 2);
});

for (const [name, ids] of [
  ['sparse', new Array(2)],
  ['negative', [-1]],
  ['fractional', [1.5]],
]) {
  test(`a ${name} worker result is an infrastructure failure, never a completed candidate`, async (t) => {
    const { pool, workers } = setup(t);
    t.after(() => pool.dispose());
    const running = pool.run({}, { stepLimit: 1 });
    const failure = assert.rejects(running, { name: 'WorkerPoolUnavailableError' });
    workers[0].emit({ type: 'ready' });
    await tick();
    const { jobId } = workers[0].messages.find((m) => m.type === 'run');
    workers[0].emit({ type: 'result', jobId, finishedMarbleIds: ids });
    await failure;
    assert.equal(workers[0].terminated, 1);
  });
}

test('a plan is frozen at registration for workers that initialize after caller edits', async (t) => {
  const { pool, workers } = setup(t);
  t.after(() => pool.dispose());
  const input = {
    ...plan,
    stage: { title: 'First', finish: { y: 100 } },
    participants: [{ name: 'Jane', count: 1, weight: 1 }],
    totalCount: 1,
    spawnPositions: [{ x: 1, y: 2 }],
  };
  const expected = structuredClone(input);
  delete expected.planId;
  const registration = pool.configurePlan(input);
  input.stage.finish.y = 200;
  input.participants[0].name = 'Chris';
  input.spawnPositions[0].y = 99;
  workers[0].emit({ type: 'ready' });
  await tick();
  const configured = () => workers[0].messages.filter((message) => message.type === 'configurePlan');
  workers[0].emit({ type: 'planReady', planId: input.planId });
  await registration;
  assert.deepEqual(configured()[0].requestWithoutSeed, expected);
  const replacement = pool.configurePlan(input);
  await tick();
  workers[0].emit({ type: 'planReady', planId: input.planId });
  await replacement;
  assert.equal(configured().length, 2);
  assert.equal(configured()[1].requestWithoutSeed.stage.finish.y, 200);
});

test('denied idle scheduling cannot stall worker readiness behind a hidden frame', async (t) => {
  const { pool, workers } = setup(t);
  t.after(() => pool.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pool.concurrency = 2;
  globalThis.requestIdleCallback = () => {
    throw new Error('restricted');
  };
  const previous = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  t.after(() => {
    if (previous === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = previous;
  });
  const ready = pool.waitForReadyConcurrency(2);
  ready.catch(() => {});
  workers[0].emit({ type: 'ready' });
  t.mock.timers.tick(16);
  assert.equal(workers.length, 2);
  workers[1].emit({ type: 'ready' });
  await ready;
});
