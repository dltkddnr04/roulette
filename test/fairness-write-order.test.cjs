const test = require('node:test');
const assert = require('node:assert/strict');
const { installOriginLock } = require('./fairness-lock.cjs');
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

test('retrying a failed first read initializes the real profile before any roster write', async (t) => {
  const store = new InMemoryFairnessStore();
  await store.saveProfile({ id: 'only', name: 'Only', createdAt: 1, updatedAt: 1 });
  const profiles = store.loadProfiles.bind(store);
  let fail = true;
  store.loadProfiles = async () => {
    if (fail) {
      fail = false;
      throw new Error('transient read failure');
    }
    // A migrated store can contain no profile matching this document's default.
    return (await profiles()).filter((row) => row.id === 'only');
  };
  const owner = new FairnessCoordinator({ store });
  t.after(() => owner.dispose());
  owner.setCurrentParticipantInputs(request.participantInputs);
  assert.equal((await owner.getState()).available, false);
  await owner.setEnabled(true);
  const state = await owner.getState();
  assert.equal(state.activeProfileId, 'only');
  assert.deepEqual(
    (await store.load('only')).filter((event) => event.type === 'participantDiscovered').map((e) => e.displayName),
    ['Alice', 'Bob']
  );
  assert.deepEqual(await store.load('default'), []);
});

test('failed profile reads stay unavailable even after a second attempt to enable Fair', async (t) => {
  const store = new InMemoryFairnessStore();
  store.loadProfiles = async () => {
    throw new Error('cannot read profiles');
  };
  const owner = new FairnessCoordinator({ store });
  t.after(() => owner.dispose());
  owner.setCurrentParticipantInputs(request.participantInputs);
  assert.equal((await owner.getState()).available, false);
  await assert.rejects(owner.setEnabled(true), /cannot read profiles/);
  assert.deepEqual(await store.load('default'), []);
});

test('a broken notification fallback cannot turn a committed write into a failed operation', async (t) => {
  let sequence = 0;
  const { owner, store } = await fixture(t, {
    createId(prefix) {
      if (prefix === 'state') throw new Error('notification error');
      return `${prefix}-${++sequence}`;
    },
  });
  const state = await owner.getState();
  assert.equal(state.enabled, true);
  assert.equal(state.error, null);
  assert.deepEqual(
    (await store.load('default')).filter((e) => e.type === 'participantDiscovered').map((e) => e.displayName),
    ['Alice', 'Bob']
  );
});

for (const mode of ['ordinary', 'event-only', 'claimed']) {
  test(`a terminal notification for ${mode} runs after Web Locks releases the origin`, async (t) => {
    const { owner, store } = await fixture(t);
    if (mode === 'event-only') store.reserve = undefined;
    const lock = installOriginLock(t);
    const draw =
      mode === 'ordinary'
        ? await owner.prepareUnconstrainedDraw(request)
        : await owner.prepareDraw(request, owner.beginStart());
    const events = [];
    owner.addStateChangeListener(() => events.push(lock()));
    await owner.confirmDraw(draw.drawId, [0], mode === 'ordinary' ? null : draw.operationToken);
    assert.deepEqual(events, [{ held: false, conflicts: 0 }]);
  });
}

for (const otherTab of [false, true]) {
  for (const terminal of ['confirm', 'cancel']) {
    test(
      `an ordinary ${terminal} waits outside the queue for a ${otherTab ? 'remote' : 'local'} strict claim`,
      { timeout: 5000 },
      async (t) => {
        const { owner, store } = await fixture(t);
        const peer = otherTab ? new FairnessCoordinator({ store }) : owner;
        if (otherTab) {
          t.after(() => peer.dispose());
          peer.setCurrentParticipantInputs(request.participantInputs);
          await peer.setEnabled(true);
        }
        const lock = installOriginLock(t);
        const ordinary = await owner.prepareUnconstrainedDraw(request);
        const strict = await peer.prepareDraw(request, peer.beginStart());
        assert.equal(lock().held, true);
        const ending =
          terminal === 'confirm' ? owner.confirmDraw(ordinary.drawId, [0], null) : owner.cancelDraw(ordinary.drawId);
        const completed = Promise.allSettled([ending]);
        // A pending terminal cannot hold up reads, the active owner, or its own release.
        await new Promise((resolve) => setImmediate(resolve));
        await owner.getState();
        const events = async () =>
          (await store.load()).filter((event) => event.drawId === ordinary.drawId).map((event) => event.type);
        assert.deepEqual(await events(), ['drawPrepared']);
        await peer.cancelDraw(strict.drawId);
        const [result] = await completed;
        assert.equal(result.status, 'fulfilled', result.reason?.message);
        if (terminal === 'confirm') assert.equal(result.value.confirmed, true);
        assert.deepEqual(await events(), ['drawPrepared', terminal === 'confirm' ? 'drawConfirmed' : 'drawCancelled']);
        validateFairnessExport(await owner.exportData());
        assert.equal(lock().held, false);
        await owner.clearData();
      }
    );
  }
}

for (const change of ['replace', 'terminal', 'dispose', 'duplicate', 'strict-balance']) {
  test(`a queued result is fenced against ${change} while a peer owns the lock`, { timeout: 5000 }, async (t) => {
    const { owner, store } = await fixture(t);
    const lock = installOriginLock(t);
    const strict = change === 'strict-balance';
    if (strict) store.reserve = undefined;
    const draw = strict
      ? await owner.prepareDraw(request, owner.beginStart())
      : await owner.prepareUnconstrainedDraw(request);
    const { acquireFairnessDrawLock } = load('src/fairness/ownership.ts');
    const held = await acquireFairnessDrawLock();
    assert.equal(held.status, 'acquired');
    const finish = () => owner.confirmDraw(draw.drawId, [0], strict ? draw.operationToken : null);
    const results = Promise.allSettled(change === 'duplicate' ? [finish(), finish()] : [finish()]);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(lock().conflicts > 0);
      if (change === 'replace') {
        const rows = await store.load();
        rows.at(-1).seed = 'replacement';
        await store.replace(rows);
        await owner.getState();
      } else if (change === 'terminal') {
        await store.append({
          type: 'drawCancelled',
          version: 2,
          eventId: 'peer-cancel',
          timestamp: 42,
          drawId: draw.drawId,
          reason: 'peer',
        });
      } else if (change === 'dispose') {
        await owner.dispose();
        const [outcome] = await results;
        assert.equal(outcome.status, 'rejected');
        assert.equal(outcome.reason.name, 'FairnessCancelledError');
      } else if (strict) {
        await store.append({
          type: 'participantExclusionChanged',
          version: 2,
          eventId: 'peer-edit',
          timestamp: 42,
          participantId: draw.event.members[0].participantId,
          excluded: true,
        });
      }
    } finally {
      held.ownership.release();
      await held.ownership.released;
    }
    const finished = await results;
    if (change !== 'dispose') {
      assert.deepEqual(
        finished.map((result) => result.value?.confirmed),
        change === 'duplicate' ? [true, false] : [false]
      );
    }
    const history = (await store.load()).filter((row) => row.drawId === draw.drawId);
    const expected =
      change === 'duplicate' ? 'drawConfirmed' : change === 'terminal' || strict ? 'drawCancelled' : undefined;
    assert.deepEqual(
      history.map((row) => row.type),
      expected ? ['drawPrepared', expected] : ['drawPrepared']
    );
    assert.equal(lock().held, false);
  });
}

test(
  'a local event store waits for the same strict release even without browser Web Locks',
  { timeout: 5000 },
  async (t) => {
    const { owner, store } = await fixture(t);
    const ordinary = await owner.prepareUnconstrainedDraw(request);
    const strict = await owner.prepareDraw(request, owner.beginStart());
    const ending = owner.confirmDraw(ordinary.drawId, [0], null);
    await new Promise((resolve) => setImmediate(resolve));
    await owner.cancelDraw(strict.drawId);
    assert.equal((await ending).confirmed, true);
    assert.deepEqual(
      (await store.load()).filter((row) => row.drawId).map((row) => row.type),
      ['drawPrepared', 'drawPrepared', 'drawCancelled', 'drawConfirmed']
    );
  }
);
