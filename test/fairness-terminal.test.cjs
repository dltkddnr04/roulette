const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { FairnessCoordinator, mapMarbleIdsToEntries } = load('src/fairnessCoordinator.ts');
const { validateFairnessExport } = load('src/fairness.ts');
const request = {
  stage: load('src/data/maps.ts').stages[0],
  mapIndex: 0,
  participantInputs: ['A', 'B'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
  currentSeed: 'physical',
};

test('a peer cancellation between a normal draw and its confirmation cannot be reported as a win', async () => {
  const store = new InMemoryFairnessStore();
  const local = new FairnessCoordinator({ store });
  const draw = await local.prepareUnconstrainedDraw(request);
  const peer = new FairnessCoordinator({ store });
  await peer.cancelDraw(draw.drawId, 'cancelled by peer');
  const result = await local.confirmDraw(draw.drawId, [0], null);
  assert.equal(result.confirmed, false);
  const history = await local.exportData();
  assert.equal(history.events.at(-1).type, 'drawCancelled');
  validateFairnessExport(history);
  await Promise.all([local.dispose(), peer.dispose()]);
});

for (const refresh of [false, true]) {
  test(`a same-ID replacement cannot inherit a result (prior refresh ${refresh})`, async () => {
    const store = new InMemoryFairnessStore();
    const local = new FairnessCoordinator({ store });
    const draw = await local.prepareUnconstrainedDraw(request);
    const events = await store.load();
    events.at(-1).seed = 'different';
    await store.replace(events);
    if (refresh) await local.getState();
    const result = await local.confirmDraw(draw.drawId, [0], null);
    assert.equal(result.confirmed, false);
    assert.deepEqual(await store.load(), events);
    await local.dispose();
  });
}

test('a late confirmation after an unrelated roster edit applies the immutable entrant snapshot', async () => {
  const store = new InMemoryFairnessStore();
  const local = new FairnessCoordinator({ store });
  const draw = await local.prepareUnconstrainedDraw(request);
  const entry = draw.event.entries[0];
  const id = entry.memberIds[0];
  await store.append({
    version: 2,
    eventId: 'peer-exclusion',
    timestamp: 42,
    type: 'participantExclusionChanged',
    participantId: id,
    excluded: true,
  });
  const result = await local.confirmDraw(draw.drawId, [entry.marbleIds[0]], null);
  assert.equal(result.confirmed, true);
  assert.equal((await local.getState()).participants.find((person) => person.id === id).fairnessCountedWins, 1);
  validateFairnessExport(await local.exportData());
  await local.dispose();
});

test('nonreservation stores verify the internal result even if no client expectations are supplied', async () => {
  const store = new InMemoryFairnessStore();
  store.reserve = undefined;
  const coordinator = new FairnessCoordinator({
    store,
    headlessRunner: async ({ seed }) => {
      const labels = mapMarbleIdsToEntries(seed, [
        { entryId: 'entry-0', count: 1 },
        { entryId: 'entry-1', count: 1 },
      ]);
      return [[...labels].find(([, label]) => label === 'entry-1')[0]];
    },
  });
  coordinator.setCurrentParticipantInputs(request.participantInputs);
  await coordinator.setEnabled(true);
  await coordinator.setParticipantExcluded((await coordinator.getState()).participants[0].id, true);
  const draw = await coordinator.prepareDraw(request, coordinator.beginStart());
  const other = 1 - draw.expectedWinnerMarbleIds[0];
  const result = await coordinator.confirmDraw(draw.drawId, [other], draw.operationToken);
  assert.equal(result.confirmed, false);
  assert.equal((await store.load()).at(-1).type, 'drawFailed');
  validateFairnessExport(await coordinator.exportData());
  await coordinator.dispose();
});

test('failure to acquire an event ID after a claim must release the draw lock for recovery', async () => {
  const store = new InMemoryFairnessStore();
  let counter = 0;
  let fail = false;
  const phases = [];
  const owner = new FairnessCoordinator({
    store,
    onDiagnostic: ({ phase }) => phases.push(phase),
    createId(prefix) {
      if (fail && prefix === 'event') throw new Error('could not create event ID');
      return `${prefix}-${++counter}`;
    },
  });
  owner.setCurrentParticipantInputs(request.participantInputs);
  await owner.setEnabled(true);
  await owner.precompute(request);
  const before = phases.filter((p) => p === 'fairness.draw-lock.release').length;
  fail = true;
  await assert.rejects(owner.prepareDraw(request, owner.beginStart()), /could not create/);
  assert.equal(phases.filter((p) => p === 'fairness.draw-lock.release').length, before + 1);
  const peer = new FairnessCoordinator({ store });
  await peer.getState();
  assert.equal((await store.load()).at(-1).type, 'drawCancelled');
  await Promise.all([owner.dispose(), peer.dispose()]);
});
