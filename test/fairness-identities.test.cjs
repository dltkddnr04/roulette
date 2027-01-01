const assert = require('node:assert/strict');
const test = require('node:test');
const { IDBFactory } = require('fake-indexeddb');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { FairnessCoordinator } = load('src/fairnessCoordinator.ts');
const { IndexedDbFairnessStore, InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { validateFairnessExport } = load('src/fairness.ts');
const input = {
  stage: load('src/data/maps.ts').stages[0],
  mapIndex: 0,
  participantInputs: ['A', 'B'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
  currentSeed: 'physical',
};

async function fixture(t, backend) {
  globalThis.indexedDB = new IDBFactory();
  const store = backend === 'memory' ? new InMemoryFairnessStore() : new IndexedDbFairnessStore();
  let counter = 0;
  const override = {};
  const owner = new FairnessCoordinator({ store, createId: (prefix) => override[prefix] ?? `${prefix}-${++counter}` });
  t.after(async () => {
    await owner.dispose();
    store.close?.();
  });
  owner.setCurrentParticipantInputs(input.participantInputs);
  await owner.setEnabled(true);
  return { store, override, owner };
}

for (const backend of ['memory', 'indexeddb']) {
  for (const target of ['epoch', 'ordinary', 'reserved']) {
    test(`${backend} rejects a duplicate ${target} identity before writing an unreadable history`, async (t) => {
      const { owner, store, override } = await fixture(t, backend);
      const first = await owner.prepareUnconstrainedDraw(input);
      await owner.cancelDraw(first.drawId);
      const events = await store.load();
      override.draw = first.drawId;
      override.epoch = first.event.epochId;
      const write = {
        epoch: () => owner.startNewEpoch(),
        ordinary: () => owner.prepareUnconstrainedDraw(input),
        reserved: () => owner.precompute(input),
      }[target];
      await assert.rejects(write(), /already exists/);
      assert.deepEqual(await store.load(), events);
      assert.deepEqual(await store.loadReservations(), []);
      validateFairnessExport(await owner.exportData());
    });
  }

  for (const phase of ['claim', 'confirm', 'recover']) {
    test(`${backend} ${phase} rejects colliding event IDs and allows recovery with a fresh ID`, async (t) => {
      const { owner, store, override } = await fixture(t, backend);
      await owner.precompute(input);
      const events = await store.load();
      const [record] = await store.loadReservations();
      if (phase === 'claim') {
        override.event = events[0].eventId;
        await assert.rejects(owner.prepareDraw(input, owner.beginStart()), /already exists/);
      } else if (phase === 'confirm') {
        const draw = await owner.prepareDraw(input, owner.beginStart());
        override.event = draw.event.eventId;
        await assert.rejects(owner.confirmDraw(draw.drawId, [0], draw.operationToken), /already exists/);
      } else {
        await owner.dispose();
        assert.equal(await store.claimReservation(record.reservationId, record), 'claimed');
        const retry = new FairnessCoordinator({ store, createId: () => 'duplicate-in-batch' });
        try {
          assert.equal((await retry.getState()).available, false);
        } finally {
          await retry.dispose();
        }
      }
      await owner.dispose();
      assert.deepEqual(await store.load(), events);
      assert.equal((await store.loadReservations())[0].state, 'claimed');
      const fresh = new FairnessCoordinator({ store });
      try {
        const state = await fresh.getState();
        assert.ok(state.available);
        assert.ok(state.participants.every((member) => member.actualWins === 0));
        assert.deepEqual(
          (await store.load()).slice(-2).map((event) => event.type),
          ['drawPrepared', 'drawCancelled']
        );
        assert.deepEqual(await store.loadReservations(), []);
        validateFairnessExport(await fresh.exportData());
      } finally {
        await fresh.dispose();
      }
    });
  }
}

for (const fault of ['existing-draw', 'peer-clear', 'long-error']) {
  test(`a failed search can only append a valid failure to its own profile (${fault})`, async (t) => {
    const store = new InMemoryFairnessStore();
    let counter = 0;
    let collision;
    let first = true;
    const owner = new FairnessCoordinator({
      store,
      createId: (prefix) => (prefix === 'draw' && collision ? collision : `${prefix}-${++counter}`),
      createCandidateSeed() {
        if (first && fault === 'peer-clear') {
          first = false;
          return 'attempt';
        }
        throw new Error(`generator failed ${fault === 'long-error' ? 'x'.repeat(3000) : ''}`);
      },
      async headlessRunner() {
        await store.clear('default');
        return [];
      },
    });
    t.after(() => owner.dispose());
    owner.setCurrentParticipantInputs(input.participantInputs);
    await owner.setEnabled(true);
    await owner.setParticipantExcluded((await owner.getState()).participants[0].id, true);
    if (fault === 'existing-draw') collision = (await owner.prepareUnconstrainedDraw(input)).drawId;
    const before = await store.load();
    await assert.rejects(owner.prepareDraw(input, owner.beginStart()), /generator failed/);
    if (fault === 'long-error') {
      const events = await store.load();
      assert.equal(events.at(-1).type, 'drawFailed');
      assert.match(events.at(-1).reason, /^generator failed/);
      assert.ok((await owner.getState()).available);
    } else assert.deepEqual(await store.load(), fault === 'peer-clear' ? [] : before);
    validateFairnessExport(await owner.exportData());
  });
}
