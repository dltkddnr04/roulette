const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { installOriginLock } = require('./fairness-lock.cjs');
const { FairnessCoordinator, mapMarbleIdsToEntries } = load('src/fairnessCoordinator.ts');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { validateFairnessExport } = load('src/fairness.ts');
const request = {
  stage: load('src/data/maps.ts').stages[0],
  mapIndex: 0,
  participantInputs: ['A+B', 'C*2'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
  currentSeed: 'roster',
};

async function setup(t, options = {}) {
  const store = new InMemoryFairnessStore();
  const owner = new FairnessCoordinator({ store, ...options });
  t.after(() => owner.dispose());
  owner.setCurrentParticipantInputs(request.participantInputs);
  await owner.setEnabled(true);
  return { owner, store };
}

test('a manually added participant cannot collide with an existing identity', async (t) => {
  let count = 0;
  let collision;
  const { owner, store } = await setup(t, {
    createId: (prefix) => (prefix === 'participant' && collision ? collision : `${prefix}-${++count}`),
  });
  collision = (await owner.getState()).participants[0].id;
  const initial = await store.load();
  await assert.rejects(owner.addParticipant('Another'), /already in use/);
  assert.deepEqual(await store.load(), initial);
  validateFairnessExport(await owner.exportData());
});

test('an edited team keeps its IDs and resolves both raw and manual names when reordering', async (t) => {
  const { owner, store } = await setup(t);
  const [a, b, c] = (await owner.getState()).participants;
  await owner.renameParticipant(b.id, 'Blue');
  await assert.rejects(owner.addParticipant(' b '), /already in use/);
  await assert.rejects(owner.renameParticipant(c.id, ' BLUE '), /already in use/);
  let n = (await store.load()).length;
  for (const inputs of [request.participantInputs, ['C*2', 'A+B'], ['A+Blue', 'C*2']]) {
    const draw = await owner.prepareDraw({ ...request, participantInputs: inputs }, owner.beginStart());
    const team = draw.event.entries.find((e) => e.memberIds.length === 2);
    assert.deepEqual(team.memberIds, [a.id, b.id]);
    assert.deepEqual(draw.event.entries.find((e) => e.count === 2).memberIds, [c.id]);
    assert.equal(draw.event.members.find((m) => m.participantId === b.id).displayName, 'Blue');
    await owner.cancelDraw(draw.drawId);
    n += 2;
    assert.equal((await store.load()).length, n);
  }
});

test('repeated identical inputs rebind after an external reset and after a profile switch', async (t) => {
  const { owner, store } = await setup(t);
  const first = (await owner.getState()).participants.map((p) => p.id);
  const target = await owner.createProfile('New');
  await store.clear('default');
  const groups = [];
  for (const profile of ['default', target.id, 'default']) {
    await owner.selectProfile(profile);
    await owner.getState();
    const draw = await owner.prepareUnconstrainedDraw(request);
    groups.push(draw.event.members.map((member) => member.participantId));
    assert.deepEqual(
      draw.event.entries.map((e) => e.memberIds.length),
      [2, 1]
    );
    await owner.cancelDraw(draw.drawId);
    validateFairnessExport(await owner.exportData());
  }
  assert.notDeepEqual(groups[0], first);
  assert.notDeepEqual(groups[0], groups[1]);
  assert.deepEqual(groups[0], groups[2]);
});

test('oversize roster input is rejected without sending the durable store offline', async (t) => {
  const { owner, store } = await setup(t);
  const prior = await store.load();
  for (const tooLong of ['A'.repeat(513), `${'A'.repeat(300)}+${'B'.repeat(300)}`, `${' '.repeat(1025)}A`]) {
    await assert.rejects(
      owner.precompute({ ...request, participantInputs: [tooLong, 'C'] }),
      /Fairness (member|group)/
    );
    assert.equal((await owner.getState()).available, true);
    assert.deepEqual(await store.load(), prior);
  }
});

test('an identity cache hit is rechecked if a peer clears history before the lock is granted', async (t) => {
  const { owner, store } = await setup(t);
  const known = (await owner.getState()).participants.map((p) => p.id);
  const granted = Promise.withResolvers();
  const pending = Promise.withResolvers();
  installOriginLock(t, undefined, () => {
    pending.resolve();
    return granted.promise;
  });
  const plan = owner.precompute(request);
  await pending.promise;
  await store.clear('default');
  granted.resolve();
  await assert.rejects(plan, { name: 'FairnessCancelledError' });
  assert.deepEqual(await store.load(), []);
  assert.deepEqual(await store.loadReservations(), []);
  const next = await owner.prepareDraw(request, owner.beginStart());
  assert.equal(
    next.event.members.some((m) => known.includes(m.participantId)),
    false
  );
  await owner.cancelDraw(next.drawId);
});

test('a cached roster never caches who is eligible after a win', async (t) => {
  const { owner } = await setup(t, {
    headlessRunner: async ({ seed }) => {
      const grid = mapMarbleIdsToEntries(seed, [
        { entryId: 'a', count: 1 },
        { entryId: 'c', count: 2 },
      ]);
      return [[...grid].find(([, v]) => v === 'c')[0]];
    },
  });
  const draw = await owner.prepareDraw(request, owner.beginStart());
  const team = draw.event.entries[0];
  assert.ok((await owner.confirmDraw(draw.drawId, team.marbleIds, draw.operationToken)).confirmed);
  const next = await owner.prepareDraw(request, owner.beginStart());
  assert.deepEqual(next.event.entries[0].memberIds, team.memberIds);
  assert.deepEqual(next.expectedWinnerEntryIds, ['entry-1']);
  assert.deepEqual(
    next.event.members.map((m) => m.effectiveBalance),
    [1, 1, 0]
  );
  await owner.cancelDraw(next.drawId);
});
