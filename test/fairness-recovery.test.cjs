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
