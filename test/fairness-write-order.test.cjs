const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { FairnessCoordinator } = load('src/fairnessCoordinator.ts');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { validateFairnessExport } = load('src/fairness.ts');

const request = {
  stage: load('src/data/maps.ts').stages[0],
  mapIndex: 0,
  participantInputs: ['Alice', 'Bob'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
  currentSeed: 'race',
};

async function fixture(t, options = {}) {
  const store = new InMemoryFairnessStore();
  const owner = new FairnessCoordinator({ store, ...options });
  t.after(() => owner.dispose());
  owner.setCurrentParticipantInputs(request.participantInputs);
  await owner.setEnabled(true);
  return { owner, store };
}

function installOriginLock(t) {
  let held = false;
  let conflicts = 0;
  const locks = {
    async request(_name, options, callback) {
      assert.equal(options.ifAvailable, true);
      if (held) {
        conflicts++;
        return callback(null);
      }
      held = true;
      try {
        return await callback({});
      } finally {
        held = false;
      }
    },
  };
  for (const [key, value] of Object.entries({ window: new EventTarget(), navigator: { locks } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  return () => ({ held, conflicts });
}

for (const terminal of ['confirm', 'cancel']) {
  test(`an ordinary ${terminal} waits for a local edit holding the origin lock`, async (t) => {
    const { store, owner } = await fixture(t);
    const prepared = await owner.prepareUnconstrainedDraw(request);
    const member = prepared.event.entries[0].memberIds[0];
    const lock = installOriginLock(t);
    const reading = Promise.withResolvers();
    const release = Promise.withResolvers();
    const stamp = store.loadHistoryStamp.bind(store);
    store.loadHistoryStamp = async (...args) => {
      reading.resolve();
      await release.promise;
      return stamp(...args);
    };
    const editing = owner.setParticipantExcluded(member, true);
    await reading.promise;
    assert.equal(lock().held, true);
    const ending =
      terminal === 'confirm'
        ? owner.confirmDraw(prepared.drawId, prepared.event.entries[0].marbleIds, null)
        : owner.cancelDraw(prepared.drawId);
    const results = Promise.allSettled([editing, ending]);
    await new Promise((done) => setImmediate(done));
    release.resolve();
    const [edit, finish] = await results;
    assert.equal(edit.status, 'fulfilled');
    assert.equal(finish.status, 'fulfilled');
    if (terminal === 'confirm') assert.equal(finish.value.confirmed, true);
    assert.deepEqual(lock(), { held: false, conflicts: 0 });
    const exported = await owner.exportData();
    validateFairnessExport(exported);
    assert.equal(exported.events.at(-1).type, terminal === 'confirm' ? 'drawConfirmed' : 'drawCancelled');
  });

  test(`a transient profile read failure cannot strand the active claim on ${terminal}`, async (t) => {
    const { store, owner } = await fixture(t);
    const lock = installOriginLock(t);
    const draw = await owner.prepareDraw(request, owner.beginStart());
    assert.equal(lock().held, true);
    const read = store.loadProfiles.bind(store);
    store.loadProfiles = async () => {
      throw new Error('temporary directory failure');
    };
    assert.equal((await owner.getState()).available, false);
    store.loadProfiles = read;
    if (terminal === 'confirm') {
      const result = await owner.confirmDraw(draw.drawId, [0], draw.operationToken);
      assert.equal(result.confirmed, true);
    } else await owner.cancelDraw(draw.drawId);
    assert.deepEqual(lock(), { held: false, conflicts: 0 });
    assert.deepEqual(await store.loadReservations(), []);
    const history = await owner.exportData();
    validateFairnessExport(history);
    assert.equal(history.events.at(-1).type, terminal === 'confirm' ? 'drawConfirmed' : 'drawCancelled');
  });
}
