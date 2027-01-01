const assert = require('node:assert/strict');
const test = require('node:test');
const { installOriginLock } = require('./fairness-lock.cjs');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { stages } = load('src/data/maps.ts');
const { FairnessCoordinator, mapMarbleIdsToEntries } = load('src/fairnessCoordinator.ts');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');

const request = () => ({
  stage: stages[0],
  mapIndex: 0,
  participantInputs: ['A', 'B'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
  currentSeed: 'current',
});
const winnerB = ({ seed }) => {
  const rows = [
    { entryId: 'entry-0', count: 1 },
    { entryId: 'entry-1', count: 1 },
  ];
  return [Array.from(mapMarbleIdsToEntries(seed, rows)).find(([, entry]) => entry === 'entry-1')[0]];
};

async function setup(options = {}, restriction = 'exclude') {
  let candidate = 0;
  const store = new InMemoryFairnessStore();
  const coordinator = new FairnessCoordinator({
    store,
    createCandidateSeed: () => ++candidate,
    headlessRunner: async (input) => winnerB(input),
    ...options,
  });
  coordinator.setCurrentParticipantInputs(request().participantInputs);
  await coordinator.setEnabled(true);
  const [first] = (await coordinator.getState()).participants;
  if (restriction === 'exclude') await coordinator.setParticipantExcluded(first.id, true);
  if (restriction === 'inactive') await coordinator.setParticipantActive(first.id, false);
  return { store, coordinator };
}

test('a fully inactive physical entry is not a free pass to skip the search', async () => {
  const { coordinator } = await setup({}, 'inactive');
  const draw = await coordinator.prepareDraw(request(), coordinator.beginStart());
  assert.deepEqual(draw.expectedWinnerEntryIds, ['entry-1']);
  assert.deepEqual(draw.expectedWinnerMarbleIds, winnerB(draw));
  await coordinator.cancelDraw(draw.drawId);
});

test('finishing at minimum concurrency releases the worker readiness listener', async () => {
  let readiness;
  const workerPool = {
    readyConcurrency: 1,
    concurrency: 3,
    waitForReadyConcurrency(_minimum, signal) {
      readiness = signal;
      return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
    run: async (input) => winnerB(input),
  };
  const { coordinator } = await setup({ workerPool });
  const plan = await coordinator.precompute(request());
  assert.equal(plan.seed, 1);
  assert.ok(readiness?.aborted);
});

test('a mutable caller cannot retarget the cached winner range or roster', async () => {
  const { coordinator } = await setup({}, 'open');
  const input = request();
  const plan = await coordinator.precompute(input);
  input.winnerRange.start = input.winnerRange.end = 1;
  assert.equal(await coordinator.tryPrepareDrawFromCache(input, coordinator.beginStart()), null);
  const original = await coordinator.tryPrepareDrawFromCache(request(), coordinator.beginStart());
  assert.equal(original.reservationId, plan.reservationId);
  await coordinator.cancelDraw(original.drawId);
});

test('a restored constrained reservation must include a matching eligible winner', async () => {
  const { coordinator, store } = await setup();
  const original = await coordinator.precompute(request());
  const [record] = await store.loadReservations();
  await store.removeReservation(record.reservationId);
  await store.reserve({ ...record, winnerEntryIds: [], winnerMarbleIds: [] });
  const reload = new FairnessCoordinator({
    store,
    createCandidateSeed: () => 'verified',
    headlessRunner: async (input) => winnerB(input),
  });
  reload.setCurrentParticipantInputs(request().participantInputs);
  await reload.setEnabled(true);
  const draw = await reload.prepareDraw(request(), reload.beginStart());
  assert.notEqual(draw.reservationId, original.reservationId);
  assert.deepEqual(draw.expectedWinnerEntryIds, ['entry-1']);
  await reload.cancelDraw(draw.drawId);
});

test('a malformed order with a duplicate marble cannot qualify the requested winning rank', async () => {
  const { coordinator } = await setup({
    headlessRunner: async (input) => {
      const [winner] = winnerB(input);
      return [input.seed === 1 ? winner : 1 - winner, winner];
    },
  });
  const plan = await coordinator.precompute({ ...request(), winnerRange: { start: 1, end: 1 } });
  assert.equal(plan.seed, 2);
});

test('a valid unscoped reservation survives migration to the default profile without a second search', async () => {
  const { coordinator, store } = await setup();
  const plan = await coordinator.precompute(request());
  const [ready] = await store.loadReservations();
  const legacyKey = JSON.parse(ready.key);
  delete legacyKey.profileId;
  await store.removeReservation(ready.reservationId);
  await store.reserve({ ...ready, key: JSON.stringify(legacyKey) });
  const restored = new FairnessCoordinator({ store, headlessRunner: async () => assert.fail('unexpected search') });
  restored.setCurrentParticipantInputs(request().participantInputs);
  await restored.setEnabled(true);
  const draw = await restored.prepareDraw(request(), restored.beginStart());
  assert.equal(draw.reservationId, plan.reservationId);
  assert.equal(draw.seed, plan.seed);
  await restored.cancelDraw(draw.drawId);
});

test('a restored reservation with swapped marble ownership is discarded conditionally', async () => {
  const { coordinator, store } = await setup();
  const original = await coordinator.precompute(request());
  const [ready] = await store.loadReservations();
  await store.removeReservation(ready.reservationId);
  const [a, b] = ready.draft.entries;
  [a.marbleIds, b.marbleIds] = [b.marbleIds, a.marbleIds];
  await store.reserve(ready);
  const restored = new FairnessCoordinator({
    store,
    createCandidateSeed: () => 'repaired',
    headlessRunner: async (input) => winnerB(input),
  });
  restored.setCurrentParticipantInputs(request().participantInputs);
  await restored.setEnabled(true);
  const draw = await restored.prepareDraw(request(), restored.beginStart());
  assert.notEqual(draw.reservationId, original.reservationId);
  assert.equal(draw.seed, 'repaired');
  await restored.cancelDraw(draw.drawId);
  assert.deepEqual(await store.loadReservations(), []);
});

test('diagnostic callbacks cannot change the outcome of a search or abort the durable write', async () => {
  const { coordinator, store } = await setup({
    onDiagnostic() {
      throw new Error('detached observer');
    },
  });
  const plan = await coordinator.precompute(request());
  assert.ok(plan.reservationId);
  assert.equal((await store.loadReservations()).length, 1);
});

test('disposing once releases a live claim and cancelling it twice records a single terminal event', async () => {
  const { coordinator, store } = await setup();
  const draw = await coordinator.prepareDraw(request(), coordinator.beginStart());
  const cancelling = coordinator.cancelDraw(draw.drawId);
  const shutdown = coordinator.dispose();
  assert.equal(coordinator.dispose(), shutdown);
  await Promise.all([shutdown, cancelling]);
  assert.equal(coordinator.isStartCurrent(draw.operationToken), false);
  assert.deepEqual(await store.loadReservations(), []);
  assert.deepEqual(
    (await store.load()).filter((event) => event.drawId === draw.drawId).map((event) => event.type),
    ['drawPrepared', 'drawCancelled']
  );
});

test('dispose settles a debounce without discarding the previously prepared seed or closing an injected store', async (t) => {
  const { coordinator, store } = await setup();
  store.close = t.mock.fn();
  const plan = await coordinator.precompute(request());
  const scheduled = coordinator.schedulePrecompute(request(), 60000);
  await coordinator.dispose();
  assert.equal(await scheduled, null);
  assert.equal(store.close.mock.callCount(), 0);
  assert.equal((await store.loadReservations())[0].reservationId, plan.reservationId);
  const restored = new FairnessCoordinator({ store });
  restored.setCurrentParticipantInputs(request().participantInputs);
  await restored.setEnabled(true);
  const resumed = await restored.prepareDraw(request(), restored.beginStart());
  assert.equal(resumed.seed, plan.seed);
  await restored.dispose();
  assert.deepEqual(
    (await store.load()).slice(-2).map((event) => event.type),
    ['drawPrepared', 'drawCancelled']
  );
});

test('a claimed search cannot be confirmed with a different marble by omitting caller expectations', async () => {
  const { coordinator, store } = await setup();
  const draw = await coordinator.prepareDraw(request(), coordinator.beginStart());
  const wrong = 1 - draw.expectedWinnerMarbleIds[0];
  const result = await coordinator.confirmDraw(draw.drawId, [wrong], draw.operationToken);
  assert.equal(result.confirmed, false);
  assert.match(result.reason, /verification/);
  assert.deepEqual(
    (await store.load()).slice(-2).map((event) => event.type),
    ['drawPrepared', 'drawFailed']
  );
});

test('an immediate disable supersedes an unresolved enable and writes no participant history', async () => {
  const store = new InMemoryFairnessStore();
  const coordinator = new FairnessCoordinator({ store });
  coordinator.setCurrentParticipantInputs(request().participantInputs);
  const enabling = coordinator.setEnabled(true);
  await coordinator.setEnabled(false);
  await enabling;
  assert.equal(coordinator.getFairnessEnabled(), false);
  assert.deepEqual(await store.load(), []);
  await coordinator.dispose();
});

test('superseding inputs before the first await cannot republish an obsolete precompute', async () => {
  const { coordinator, store } = await setup({}, 'open');
  const pending = coordinator.precompute(request());
  coordinator.setCurrentParticipantInputs(['C', 'D']);
  await assert.rejects(pending, { name: 'FairnessCancelledError' });
  await coordinator.getState();
  assert.deepEqual(await store.loadReservations(), []);
  assert.deepEqual(
    (await coordinator.getState()).participants.filter((p) => p.active).map((p) => p.displayName),
    ['C', 'D']
  );
  await coordinator.dispose();
});

test('cancelling while the reservation list loads cannot restart the cancelled plan', async () => {
  const { coordinator, store } = await setup({}, 'open');
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const read = store.loadReservations.bind(store);
  store.loadReservations = async (profile) => {
    started.resolve();
    await resume.promise;
    return read(profile);
  };
  const pending = coordinator.precompute(request());
  await started.promise;
  coordinator.invalidatePrecompute();
  resume.resolve();
  await assert.rejects(pending, { name: 'FairnessCancelledError' });
  assert.deepEqual(await store.loadReservations(), []);
  await coordinator.dispose();
});

test('concurrent identical callers share one physical reservation write', async () => {
  const { coordinator, store } = await setup({}, 'open');
  let writes = 0;
  const reserve = store.reserve.bind(store);
  store.reserve = async (row) => {
    writes++;
    return reserve(row);
  };
  const plans = await Promise.all(Array.from({ length: 5 }, () => coordinator.precompute(request())));
  assert.equal(writes, 1);
  assert.equal(new Set(plans.map((plan) => plan.reservationId)).size, 1);
  await coordinator.dispose();
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
async function contendedInputs(t) {
  const { coordinator, store } = await setup({}, 'none');
  t.after(() => coordinator.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let busy = true;
  let attempts = 0;
  installOriginLock(t, () => {
    attempts++;
    return busy;
  });
  return {
    coordinator,
    store,
    attempts: () => attempts,
    release: () => {
      busy = false;
    },
  };
}

test('a busy peer that publishes no change does not lose the latest input edit', async (t) => {
  const { coordinator, attempts, release } = await contendedInputs(t);
  coordinator.setCurrentParticipantInputs(['A', 'B', 'C']);
  await flush();
  assert.equal(attempts(), 1);
  release();
  t.mock.timers.tick(100);
  await flush();
  assert.deepEqual(
    (await coordinator.getState()).participants.map((p) => p.displayName),
    ['A', 'B', 'C']
  );
  assert.equal(attempts(), 2);
});

for (const action of ['edit', 'restore', 'same-restore', 'clear', 'disable', 'dispose']) {
  test(`a pending busy retry cannot outlive ${action}`, async (t) => {
    const { coordinator, store, release, attempts } = await contendedInputs(t);
    coordinator.setCurrentParticipantInputs(['A', 'B', 'Stale']);
    await flush();
    release();
    if (action === 'edit') coordinator.setCurrentParticipantInputs(['A', 'B', 'New']);
    if (action === 'restore') coordinator.setCurrentParticipantInputs(['A', 'B', 'Replay'], true);
    if (action === 'clear') await coordinator.clearData();
    if (action === 'same-restore') coordinator.setCurrentParticipantInputs(['A', 'B', 'Stale'], true);
    if (action === 'disable') await coordinator.setEnabled(false);
    if (action === 'dispose') await coordinator.dispose();
    await flush();
    const calls = attempts();
    t.mock.timers.tick(20000);
    await flush();
    assert.equal(attempts(), calls);
    const discoveries = (await store.load())
      .filter((event) => event.type === 'participantDiscovered')
      .map((event) => event.displayName);
    assert.deepEqual(discoveries, action === 'clear' ? [] : action === 'edit' ? ['A', 'B', 'New'] : ['A', 'B']);
  });
}

test('persistent contention bounds retries and never disables Fair mode', async (t) => {
  const { coordinator, attempts } = await contendedInputs(t);
  coordinator.setCurrentParticipantInputs(['A', 'B', 'C']);
  for (let i = 0; i < 12; i++) {
    await flush();
    t.mock.timers.tick(60000);
  }
  assert.ok(attempts() > 1 && attempts() <= 5);
  assert.equal((await coordinator.getState()).enabled, true);
});

for (const fault of ['none', 'duplicate', 'swapped', 'truncated', 'foreign', 'changed-balance', 'ineligible']) {
  test(`a restored second-rank search validates the entire finish order (${fault})`, async (t) => {
    const input = { ...request(), winnerRange: { start: 1, end: 1 } };
    const finish = ({ seed }) => {
      const [b] = winnerB({ seed });
      return [1 - b, b];
    };
    const { coordinator, store } = await setup({ headlessRunner: async (input) => finish(input) });
    const plan = await coordinator.precompute(input);
    await coordinator.dispose();
    const [row] = await store.loadReservations();
    await store.removeReservation(row.reservationId);
    if (fault === 'duplicate') row.winnerMarbleIds[0] = row.winnerMarbleIds[1];
    if (fault === 'swapped') row.winnerEntryIds.reverse();
    if (fault === 'truncated') {
      row.winnerMarbleIds.pop();
      row.winnerEntryIds.pop();
    }
    if (fault === 'foreign') row.winnerMarbleIds[0] = 2;
    if (fault === 'changed-balance') row.draft.members[0].effectiveBalance++;
    if (fault === 'ineligible') {
      row.winnerMarbleIds.reverse();
      row.winnerEntryIds.reverse();
    }
    await store.reserve(row);
    let runs = 0;
    const owner = new FairnessCoordinator({
      store,
      createCandidateSeed: () => 'fallback',
      headlessRunner: async (request) => {
        runs++;
        return finish(request);
      },
    });
    t.after(() => owner.dispose());
    owner.setCurrentParticipantInputs(input.participantInputs);
    await owner.setEnabled(true);
    const draw = await owner.prepareDraw(input, owner.beginStart());
    assert.equal(draw.seed, fault === 'none' ? plan.seed : 'fallback');
    assert.equal(runs, fault === 'none' ? 0 : 1);
    assert.deepEqual(draw.expectedWinnerEntryIds, ['entry-1']);
    assert.ok((await owner.confirmDraw(draw.drawId, winnerB(draw), draw.operationToken)).confirmed);
  });
}

test('worker plan cleanup cannot undo an already durable draw or dispose a caller-owned pool', async (t) => {
  let drops = 0;
  let disposals = 0;
  let workerRuns = 0;
  const { coordinator, store } = await setup({
    workerPool: {
      concurrency: 1,
      async run(input) {
        workerRuns++;
        return winnerB(input);
      },
      dropPlan() {
        drops++;
        throw new Error('pool has shut down');
      },
      dispose() {
        disposals++;
      },
    },
  });
  t.after(() => coordinator.dispose());
  const draw = await coordinator.prepareDraw(request(), coordinator.beginStart());
  const result = await coordinator.confirmDraw(draw.drawId, winnerB(draw), draw.operationToken);
  assert.ok(result.confirmed);
  assert.equal((await store.load()).filter((event) => event.type === 'drawConfirmed').length, 1);
  assert.equal(drops, 1);
  const next = await coordinator.prepareDraw(request(), coordinator.beginStart());
  await coordinator.cancelDraw(next.drawId);
  assert.equal(workerRuns, 1);
  await coordinator.dispose();
  assert.equal(disposals, 0);
});

test('disposal drains an accepted state refresh without opening the store for late clients', async () => {
  const { coordinator, store } = await setup();
  const reading = Promise.withResolvers();
  const done = Promise.withResolvers();
  const read = store.loadHistoryStamp.bind(store);
  store.loadHistoryStamp = async (profile) => {
    reading.resolve();
    await done.promise;
    return read(profile);
  };
  const first = coordinator.getState();
  await reading.promise;
  let closed = false;
  const shutdown = coordinator.dispose().then(() => {
    closed = true;
  });
  await new Promise(setImmediate);
  const atBoundary = closed;
  done.resolve();
  await Promise.all([first, shutdown]);
  assert.equal(atBoundary, false);
  assert.equal(closed, true);
});

for (const operation of ['confirm', 'cancel']) {
  test(`${operation} received after disposal cannot append to the old profile`, async () => {
    const { coordinator, store } = await setup({}, 'open');
    const draw = await coordinator.prepareUnconstrainedDraw(request());
    const before = await store.load();
    await coordinator.dispose();
    if (operation === 'cancel') await coordinator.cancelDraw(draw.drawId);
    else assert.equal((await coordinator.confirmDraw(draw.drawId, [0], null)).confirmed, false);
    assert.deepEqual(await store.load(), before);
  });
}
