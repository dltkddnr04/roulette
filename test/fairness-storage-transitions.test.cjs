const assert = require('node:assert/strict');
const test = require('node:test');
const { IDBFactory } = require('fake-indexeddb');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { IndexedDbFairnessStore, InMemoryFairnessStore } = loadTypeScriptModule('src/fairnessStore.ts');

const reservation = (overrides = {}) => ({
  profileId: 'one',
  reservationId: 'reservation',
  drawId: 'draw',
  key: 'key',
  seed: 'seed',
  winnerMarbleIds: [0],
  winnerEntryIds: ['entry'],
  rulesetVersion: 1,
  state: 'ready',
  draft: {},
  ...overrides,
});
const identity = (r) => ({
  profileId: r.profileId,
  reservationId: r.reservationId,
  drawId: r.drawId,
  key: r.key,
  seed: r.seed,
  rulesetVersion: r.rulesetVersion,
});
const base = (type, eventId) => ({ version: 2, type, eventId, timestamp: 1 });
const prepared = () => ({
  ...base('drawPrepared', 'prepared'),
  drawId: 'draw',
  epochId: 'epoch',
  seed: 'seed',
  mapIndex: 0,
  mapTitle: 'Map',
  rawParticipantInputs: ['A'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
  fairnessEnabledAtDraw: true,
  policy: { id: 'strict-balance-v1', version: 1 },
  members: [
    { participantId: 'A', displayName: 'A', active: true, excluded: false, included: true, effectiveBalance: 0 },
  ],
  entries: [
    { entryId: 'entry', displayName: 'A', rawInput: 'A', memberIds: ['A'], weight: 1, count: 1, marbleIds: [0] },
  ],
});
const cancelled = () => ({ ...base('drawCancelled', 'cancelled'), drawId: 'draw', reason: 'cancelled' });

function fresh(backend) {
  globalThis.indexedDB = new IDBFactory();
  return backend === 'memory' ? new InMemoryFairnessStore() : new IndexedDbFairnessStore();
}

for (const backend of ['memory', 'indexeddb']) {
  test(`${backend}: claims are exclusive and identity includes profile, seed and ruleset`, async () => {
    const store = fresh(backend);
    const r = reservation();
    await store.reserve(r);
    for (const mismatch of [{ profileId: 'two' }, { seed: 'other' }, { rulesetVersion: 2 }, { key: 'other' }]) {
      assert.equal(await store.claimReservation(r.reservationId, { ...identity(r), ...mismatch }), 'mismatch');
      assert.equal(await store.discardReadyReservation(r.reservationId, { ...identity(r), ...mismatch }), 'mismatch');
    }
    const results = await Promise.all([
      store.claimReservation(r.reservationId, identity(r)),
      store.claimReservation(r.reservationId, identity(r)),
    ]);
    assert.deepEqual(results, ['claimed', 'already-claimed']);
    assert.equal(await store.discardReadyReservation(r.reservationId, identity(r)), 'claimed');
    assert.deepEqual(await store.loadReservations('two'), []);
    assert.equal((await store.loadReservations('one'))[0].state, 'claimed');
  });

  test(`${backend}: recovery validates identity before changing history or removing reservation`, async () => {
    const store = fresh(backend);
    const r = reservation();
    await store.reserve(r);
    await assert.rejects(store.recoverClaimedReservation(r.reservationId, prepared(), cancelled(), identity(r)));
    assert.deepEqual(await store.loadHistoryStamp('one'), { revision: 0, eventCount: 0, tailEventId: null });
    assert.equal((await store.loadReservations('one')).length, 1);
    await store.claimReservation(r.reservationId, identity(r));
    await assert.rejects(
      store.recoverClaimedReservation(r.reservationId, prepared(), cancelled(), { ...identity(r), seed: 'other' })
    );
    await store.recoverClaimedReservation(r.reservationId, prepared(), cancelled(), identity(r));
    assert.deepEqual(await store.loadHistoryStamp('one'), { revision: 1, eventCount: 2, tailEventId: 'cancelled' });
    assert.deepEqual(await store.loadReservations('one'), []);
    assert.deepEqual(await store.loadHistoryStamp('two'), { revision: 0, eventCount: 0, tailEventId: null });
  });
}

for (const backend of ['memory', 'indexeddb']) {
  test(`${backend}: retrying a reserve cannot replace another profile or downgrade a claim`, async () => {
    globalThis.indexedDB = new IDBFactory();
    const store = backend === 'memory' ? new InMemoryFairnessStore() : new IndexedDbFairnessStore();
    const r = reservation();
    await store.reserve(r);
    await store.claimReservation(r.reservationId, identity(r));
    await store.reserve(r);
    assert.equal((await store.loadReservations('one'))[0].state, 'claimed');
    await assert.rejects(store.reserve(reservation({ profileId: 'two' })));
    await assert.rejects(store.reserve(reservation({ draft: { changed: true } })));
    assert.equal((await store.loadReservations('one'))[0].state, 'claimed');
    assert.deepEqual(await store.loadReservations('two'), []);
  });
}

test('quarantined claims remain scoped across overlapping loads and unknown profiles fail closed', async () => {
  globalThis.indexedDB = new IDBFactory();
  const store = new IndexedDbFairnessStore();
  await store.loadReservations('one');
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('marble-roulette-fairness-v1', 3);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('reservations', 'readwrite');
      const records = tx.objectStore('reservations');
      records.put({ reservationId: 'bad-one', profileId: 'one', state: 'claimed' });
      records.put({ reservationId: 'bad-unknown', profileId: 42, state: 'claimed' });
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    await Promise.all([store.loadReservations('one'), store.loadReservations('two')]);
    assert.equal(await store.hasQuarantinedClaimedReservations('one'), true);
    assert.equal(await store.hasQuarantinedClaimedReservations('two'), true);
    await store.removeReservation('bad-unknown');
    await Promise.all([store.loadReservations('two'), store.loadReservations('one')]);
    assert.equal(await store.hasQuarantinedClaimedReservations('one'), true);
    assert.equal(await store.hasQuarantinedClaimedReservations('two'), false);
  } finally {
    db.close();
  }
});

test('separate IndexedDB connections cannot reserve the same ID for different profiles', async () => {
  globalThis.indexedDB = new IDBFactory();
  const first = new IndexedDbFairnessStore();
  const second = new IndexedDbFairnessStore();
  const results = await Promise.allSettled([
    first.reserve(reservation()),
    second.reserve(reservation({ profileId: 'two' })),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  const one = await first.loadReservations('one');
  const two = await second.loadReservations('two');
  assert.equal(one.length + two.length, 1);
});

test('memory returns an empty history for an unknown profile', async () => {
  const store = new InMemoryFairnessStore();
  assert.deepEqual(await store.load('unknown'), []);
  assert.deepEqual(await store.loadHistoryStamp('unknown'), { revision: 0, eventCount: 0, tailEventId: null });
});

test('a previously blocked IndexedDB open closes its late connection without affecting a retry', async (t) => {
  const pending = [];
  const original = globalThis.indexedDB;
  t.after(() => {
    globalThis.indexedDB = original;
  });
  globalThis.indexedDB = {
    open() {
      const request = { result: { close: t.mock.fn() } };
      pending.push(request);
      return request;
    },
  };
  const store = new IndexedDbFairnessStore();
  const blocked = store.open();
  pending[0].onblocked();
  await assert.rejects(blocked, /blocked/);
  const retried = store.open();
  pending[1].onsuccess();
  pending[0].onsuccess();
  assert.equal(await retried, pending[1].result);
  assert.equal(await store.open(), pending[1].result);
  assert.equal(pending[0].result.close.mock.callCount(), 1);
  assert.equal(pending[1].result.close.mock.callCount(), 0);
  store.close();
  store.close();
  await Promise.resolve();
  assert.equal(pending[1].result.close.mock.callCount(), 1);
});

test('closing a store during database open rejects the old request and releases later versions independently', async (t) => {
  const pending = [];
  const original = globalThis.indexedDB;
  t.after(() => {
    globalThis.indexedDB = original;
  });
  globalThis.indexedDB = {
    open() {
      const request = { result: { close: t.mock.fn() } };
      pending.push(request);
      return request;
    },
  };
  const store = new IndexedDbFairnessStore();
  const first = store.open();
  assert.equal(store.open(), first);
  store.close();
  const replacement = store.open();
  pending[1].onsuccess();
  pending[0].onsuccess();
  await assert.rejects(first, /unavailable/);
  assert.equal(await replacement, pending[1].result);
  assert.equal(pending[0].result.close.mock.callCount(), 1);
  pending[1].result.onversionchange();
  const newest = store.open();
  pending[2].onsuccess();
  pending[1].result.onclose();
  assert.equal(await newest, pending[2].result);
  assert.equal(await store.open(), pending[2].result);
  store.close();
  assert.deepEqual(
    pending.map((r) => r.result.close.mock.callCount()),
    [1, 1, 1]
  );
});

for (const backend of ['memory', 'indexeddb']) {
  test(`${backend}: reservations detach public input and output including nested draft arrays`, async () => {
    const store = fresh(backend);
    await store.appendMany(
      [
        { ...base('epochStarted', 'init'), epochId: 'epoch' },
        {
          ...base('participantDiscovered', 'member'),
          participantId: 'A',
          displayName: 'A',
          active: true,
          excluded: false,
        },
      ],
      'one'
    );
    const input = reservation({ draft: prepared() });
    const storing = store.reserve(input);
    input.draft.entries[0].marbleIds[0] = 7;
    input.winnerEntryIds[0] = 'changed';
    await storing;
    const [first] = await store.loadReservations('one');
    assert.equal(first.winnerEntryIds[0], 'entry');
    assert.deepEqual(first.draft.entries[0].marbleIds, [0]);
    first.draft.members[0].displayName = 'modified';
    first.winnerMarbleIds.length = 0;
    assert.equal(await store.claimReservation('reservation', identity(input)), 'claimed');
    const [claimed] = await store.loadReservations('one');
    assert.equal(claimed.draft.members[0].displayName, 'A');
    assert.deepEqual(claimed.winnerMarbleIds, [0]);
    assert.equal(claimed.state, 'claimed');
    const event = prepared();
    const ending = store.finalizeReservation('reservation', event, cancelled(), identity(input));
    event.entries[0].memberIds.length = 0;
    await ending;
    assert.deepEqual((await store.load('one')).at(-2).entries[0].memberIds, ['A']);
    store.close?.();
  });
}
