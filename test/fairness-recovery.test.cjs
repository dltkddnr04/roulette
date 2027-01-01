const assert = require('node:assert/strict');
const test = require('node:test');
const { IDBFactory } = require('fake-indexeddb');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { InMemoryFairnessStore, IndexedDbFairnessStore } = load('src/fairnessStore.ts');
const { FairnessCoordinator } = load('src/fairnessCoordinator.ts');
const { validateFairnessExport } = load('src/fairness.ts');
const { stages } = load('src/data/maps.ts');

const request = {
  stage: stages[0],
  mapIndex: 0,
  participantInputs: ['A', 'B'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
  currentSeed: 'round-one',
};

async function prepare(backend = 'memory') {
  globalThis.indexedDB = new IDBFactory();
  const store = backend === 'memory' ? new InMemoryFairnessStore() : new IndexedDbFairnessStore();
  const owner = new FairnessCoordinator({ store });
  owner.setCurrentParticipantInputs(request.participantInputs);
  await owner.setEnabled(true);
  await owner.precompute(request);
  const [reservation] = await store.loadReservations();
  assert.equal(reservation.state, 'ready');
  await owner.dispose();
  return { store, reservation };
}

function prepared(reservation) {
  return {
    ...reservation.draft,
    version: 2,
    type: 'drawPrepared',
    eventId: 'previous-prepare',
    timestamp: 33,
    drawId: reservation.drawId,
  };
}

const cancelled = (r) => ({
  version: 2,
  type: 'drawCancelled',
  eventId: 'peer-terminal',
  timestamp: 34,
  drawId: r.drawId,
  reason: 'peer',
});
const eventsOf = async (store, r) => (await store.load()).filter((e) => e.drawId === r.drawId);

for (const backend of ['memory', 'indexeddb']) {
  test(`${backend} restores one interrupted draw without discarding unrelated reservations`, async () => {
    const { store, reservation: r } = await prepare(backend);
    const other = { ...r, key: 'unrelated', reservationId: 'unrelated', drawId: 'other' };
    await store.reserve(other);
    assert.equal(await store.claimReservation(r.reservationId, r), 'claimed');
    const reload = new FairnessCoordinator({ store });
    const states = await Promise.all([reload.getState(), reload.getState(), reload.getState()]);
    assert.ok(states.every((state) => state.available));
    assert.deepEqual(
      (await eventsOf(store, r)).map((e) => e.type),
      ['drawPrepared', 'drawCancelled']
    );
    assert.deepEqual(await store.loadReservations(), [other]);
    validateFairnessExport(await reload.exportData());
    await reload.dispose();
    const again = new FairnessCoordinator({ store });
    await again.getState();
    assert.equal((await eventsOf(store, r)).length, 2);
    await again.dispose();
    store.close?.();
  });

  test(`${backend} only appends a terminal for legacy prepared + ready and preserves wins`, async () => {
    const { store, reservation: r } = await prepare(backend);
    await store.append(prepared(r));
    const reload = new FairnessCoordinator({ store });
    const state = await reload.getState();
    assert.ok(state.available);
    assert.ok(state.participants.every((p) => p.actualWins === 0));
    assert.deepEqual(
      (await eventsOf(store, r)).map((e) => e.type),
      ['drawPrepared', 'drawCancelled']
    );
    assert.deepEqual(await store.loadReservations(), []);
    await reload.dispose();
    store.close?.();
  });

  test(`${backend} a delayed terminal cleanup cannot delete a reused reservation ID`, async () => {
    const { store, reservation: r } = await prepare(backend);
    for (const old of [
      { seed: 'previous' },
      { profileId: 'another' },
      { rulesetVersion: 0 },
      { drawId: 'other' },
      { key: 'old' },
    ]) {
      await store.removeReservation(r.reservationId, { ...r, ...old });
      assert.deepEqual(await store.loadReservations(), [r]);
    }
    await store.removeReservation(r.reservationId, r);
    assert.deepEqual(await store.loadReservations(), []);
    store.close?.();
  });
}

test('startup rechecks journal and claim inside the lock when a peer finalizes first', async () => {
  const { store, reservation: r } = await prepare();
  assert.equal(await store.claimReservation(r.reservationId, r), 'claimed');
  const read = store.loadReservations.bind(store);
  let first = true;
  store.loadReservations = async (profile) => {
    const records = await read(profile);
    if (first) {
      first = false;
      await store.recoverClaimedReservation(r.reservationId, prepared(r), cancelled(r), r);
    }
    return records;
  };
  const reload = new FairnessCoordinator({ store });
  assert.equal((await reload.getState()).available, true);
  assert.deepEqual(
    (await eventsOf(store, r)).map((e) => e.eventId),
    ['previous-prepare', 'peer-terminal']
  );
  validateFairnessExport(await reload.exportData());
  await reload.dispose();
});

test('two orphan rows for one draw produce a single recovery pair', async () => {
  const { store, reservation: r } = await prepare();
  assert.equal(await store.claimReservation(r.reservationId, r), 'claimed');
  await store.reserve({ ...r, state: 'claimed', reservationId: 'duplicate' });
  const reload = new FairnessCoordinator({ store });
  assert.equal((await reload.getState()).available, true);
  assert.deepEqual(
    (await eventsOf(store, r)).map((e) => e.type),
    ['drawPrepared', 'drawCancelled']
  );
  assert.deepEqual(await store.loadReservations(), []);
  await reload.dispose();
});

test('a claimed draft from an unknown epoch cannot contaminate history or be reused', async () => {
  const { store, reservation: r } = await prepare();
  await store.removeReservation(r.reservationId);
  await store.reserve({ ...r, state: 'claimed', draft: { ...r.draft, epochId: 'absent' } });
  const reload = new FairnessCoordinator({ store });
  const before = await store.load();
  await reload.getState();
  assert.deepEqual(await store.load(), before);
  assert.equal((await store.loadReservations())[0].state, 'claimed');
  assert.equal(await reload.precompute(request), null);
  validateFairnessExport(await reload.exportData());
  await reload.clearData();
  assert.deepEqual(await store.loadReservations(), []);
  await reload.dispose();
});

for (const backend of ['memory', 'indexeddb']) {
  for (const exit of ['aborted', 'committed', 'prefix']) {
    test(`${backend} retries ${exit} settlement in the same tab without losing or duplicating a draw`, async (t) => {
      const { store } = await prepare(backend);
      const owner = new FairnessCoordinator({ store });
      t.after(async () => {
        await owner.dispose();
        store.close?.();
      });
      owner.setCurrentParticipantInputs(request.participantInputs);
      await owner.setEnabled(true);
      const draw = await owner.prepareDraw(request, owner.beginStart());
      const finalize = store.finalizeReservation.bind(store);
      store.finalizeReservation = async (...args) => {
        if (exit === 'committed') await finalize(...args);
        if (exit === 'prefix') await store.append(args[1]);
        throw new Error('ambiguous transaction outcome');
      };
      await assert.rejects(owner.confirmDraw(draw.drawId, [0], draw.operationToken), /ambiguous transaction/);
      store.finalizeReservation = finalize;

      // Reading the state is allowed to schedule recovery. It may never
      // export a speculative event as a successful durable write.
      const before = await eventsOf(store, draw);
      assert.equal(before.length, exit === 'aborted' ? 0 : exit === 'prefix' ? 1 : 2);
      assert.deepEqual(
        (await owner.exportData()).events.filter((e) => e.drawId === draw.drawId),
        before
      );
      await owner.setEnabled(true);
      const types = ['drawPrepared', exit === 'committed' ? 'drawConfirmed' : 'drawCancelled'];
      assert.deepEqual(
        (await eventsOf(store, draw)).map((e) => e.type),
        types
      );
      assert.deepEqual(await store.loadReservations(), []);
      validateFairnessExport(await owner.exportData());
      await owner.dispose();
      const peer = new FairnessCoordinator({ store });
      t.after(() => peer.dispose());
      const state = await peer.getState();
      assert.equal(state.available, true);
      assert.equal(
        state.participants.reduce((n, p) => n + p.actualWins, 0),
        exit === 'committed' ? 1 : 0
      );
      assert.deepEqual(
        (await eventsOf(store, draw)).map((e) => e.type),
        types
      );
      validateFairnessExport(await peer.exportData());
    });
  }
}

for (const backend of ['memory', 'indexeddb']) {
  test(`${backend} a ready row must have an exportable draw ID before it can be reused`, async (t) => {
    const { store, reservation: r } = await prepare(backend);
    await store.removeReservation(r.reservationId);
    await store.reserve({ ...r, drawId: '   ' });
    const reload = new FairnessCoordinator({ store });
    t.after(async () => {
      await reload.dispose();
      store.close?.();
    });
    reload.setCurrentParticipantInputs(request.participantInputs);
    await reload.setEnabled(true);
    const plan = await reload.precompute(request);
    assert.notEqual(plan.reservationId, r.reservationId);
    const draw = await reload.prepareDraw(request, reload.beginStart());
    const result = await reload.confirmDraw(draw.drawId, [0], draw.operationToken);
    assert.equal(result.confirmed, true);
    validateFairnessExport(await reload.exportData());
  });
}

for (const terminal of [false, true]) {
  const kind = terminal ? 'terminal' : 'obsolete ready';
  const method = terminal ? 'removeReservation' : 'discardReadyReservation';

  const leftover = async () => {
    const { store, reservation } = await prepare();
    if (terminal) await store.appendMany([prepared(reservation), cancelled(reservation)]);
    else {
      await store.removeReservation(reservation.reservationId);
      await store.reserve({ ...reservation, rulesetVersion: 0 });
    }
    return store;
  };

  test(`failed ${kind} cleanup cannot disable the active profile`, async (t) => {
    const store = await leftover();
    store[method] = () => {
      throw new Error('synchronous cleanup failure');
    };
    const owner = new FairnessCoordinator({ store });
    t.after(() => owner.dispose());
    assert.ok((await owner.getState()).available);
    assert.equal((await store.loadReservations()).length, 1);
    assert.equal((await store.load()).filter((event) => event.type === 'drawCancelled').length, Number(terminal));
  });

  test(`overlapping reads share ${kind} cleanup and disposal waits for it`, async (t) => {
    const store = await leftover();
    const remove = store[method].bind(store);
    const done = Promise.withResolvers();
    const calls = [];
    store[method] = async (...args) => {
      calls.push(args);
      await done.promise;
      return remove(...args);
    };
    const owner = new FairnessCoordinator({ store });
    t.after(() => {
      done.resolve();
      return owner.dispose();
    });
    await Promise.all([owner.getState(), owner.getState(), owner.getState()]);
    let closed = false;
    const closing = owner.dispose().then(() => {
      closed = true;
    });
    await new Promise(setImmediate);
    assert.equal(calls.length, 1);
    assert.equal(closed, false);
    done.resolve();
    await closing;
    assert.deepEqual(await store.loadReservations(), []);
  });
}
