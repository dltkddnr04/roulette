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

test('legacy storage cannot transfer a strict result to a different document after reload', async (t) => {
  const store = new InMemoryFairnessStore();
  store.reserve = undefined;
  const owner = new FairnessCoordinator({
    store,
    headlessRunner: async ({ seed }) => {
      const owners = mapMarbleIdsToEntries(seed, [
        { entryId: 'entry-0', count: 1 },
        { entryId: 'entry-1', count: 1 },
      ]);
      return [[...owners].find(([, id]) => id === 'entry-1')[0]];
    },
  });
  owner.setCurrentParticipantInputs(request.participantInputs);
  await owner.setEnabled(true);
  await owner.setParticipantExcluded((await owner.getState()).participants[0].id, true);
  const draw = await owner.prepareDraw(request, owner.beginStart());
  const forbidden = draw.event.entries[0].marbleIds[0];
  assert.notEqual(forbidden, draw.expectedWinnerMarbleIds[0]);
  await owner.dispose();
  const peer = new FairnessCoordinator({ store });
  t.after(() => peer.dispose());
  for (const id of [forbidden, draw.expectedWinnerMarbleIds[0]]) {
    assert.equal((await peer.confirmDraw(draw.drawId, [id], null, null, [id])).confirmed, false);
  }
  assert.equal((await store.load()).at(-1).type, 'drawPrepared');
  await peer.cancelDraw(draw.drawId);
  assert.equal((await store.load()).at(-1).type, 'drawCancelled');
  validateFairnessExport(await peer.exportData());
});

for (const capability of ['reserve', 'claimReservation']) {
  test(`overlapping strict draws without ${capability} recheck the balance under the terminal lock`, async (t) => {
    const store = new InMemoryFairnessStore();
    store[capability] = undefined;
    const owners = [new FairnessCoordinator({ store }), new FairnessCoordinator({ store })];
    t.after(() => Promise.all(owners.map((owner) => owner.dispose())));
    const draws = [];
    for (const owner of owners) {
      owner.setCurrentParticipantInputs(request.participantInputs);
      await owner.setEnabled(true);
      draws.push(await owner.prepareDraw(request, owner.beginStart()));
    }
    const winner = draws[0].event.entries[0].marbleIds[0];
    assert.equal(draws[1].event.entries[0].marbleIds[0], winner);
    const outcomes = [];
    for (const [index, draw] of draws.entries()) {
      outcomes.push((await owners[index].confirmDraw(draw.drawId, [winner], draw.operationToken)).confirmed);
    }
    assert.deepEqual(outcomes, [true, false]);
    const state = await owners[1].getState();
    assert.deepEqual(
      state.participants.map((p) => p.fairnessCountedWins),
      [1, 0]
    );
    assert.equal((await store.load()).at(-1).type, 'drawCancelled');
    validateFairnessExport(await owners[1].exportData());
  });
}

test('a strict one-rank draw rejects multiple winning marbles even if they have the same owner', async (t) => {
  const store = new InMemoryFairnessStore();
  const owner = new FairnessCoordinator({ store });
  t.after(() => owner.dispose());
  const inputs = ['Alice*2', 'Bob'];
  owner.setCurrentParticipantInputs(inputs);
  await owner.setEnabled(true);
  const draw = await owner.prepareDraw({ ...request, participantInputs: inputs }, owner.beginStart());
  const confirmation = await owner.confirmDraw(draw.drawId, draw.event.entries[0].marbleIds, draw.operationToken);
  assert.equal(confirmation.confirmed, false);
  assert.equal((await store.load()).at(-1).type, 'drawFailed');
  validateFairnessExport(await owner.exportData());
});

for (const invalidatedBefore of [true, false]) {
  test(`confirmation observes the token and marble IDs at the finish line (previously stale ${invalidatedBefore})`, async (t) => {
    const store = new InMemoryFairnessStore();
    const owner = new FairnessCoordinator({ store });
    t.after(() => owner.dispose());
    owner.setCurrentParticipantInputs(request.participantInputs);
    await owner.setEnabled(true);
    const draw = await owner.prepareDraw(request, owner.beginStart());
    const ids = [draw.event.entries[0].marbleIds[0]];
    const expected = ids.slice();
    if (invalidatedBefore) owner.invalidateStart();
    const recording = owner.confirmDraw(draw.drawId, ids, draw.operationToken, null, expected);
    ids[0] = 100;
    expected[0] = 101;
    owner.invalidateStart();
    assert.equal((await recording).confirmed, !invalidatedBefore);
    const history = await owner.exportData();
    assert.equal(history.events.at(-1).type, invalidatedBefore ? 'drawCancelled' : 'drawConfirmed');
    validateFairnessExport(history);
  });
}

for (const strict of [true, false]) {
  test(`an on-demand prepared event is detached even on the fast start path (strict ${strict})`, async (t) => {
    const store = new InMemoryFairnessStore();
    const owner = new FairnessCoordinator({ store });
    t.after(() => owner.dispose());
    owner.setCurrentParticipantInputs(request.participantInputs);
    await owner.setEnabled(strict);
    const draw = strict
      ? await owner.prepareDraw(request, owner.beginStart(), { includeEvent: false })
      : await owner.prepareUnconstrainedDraw(request, { includeEvent: false });
    const id = draw.event.entries[0].marbleIds[0];
    const name = draw.event.entries[0].displayName;
    draw.event.entries[0].marbleIds.length = 0;
    draw.event.entries[0].displayName = 'modified';
    const result = await owner.confirmDraw(draw.drawId, [id], strict ? draw.operationToken : null);
    assert.equal(result.confirmed, true);
    const history = await owner.exportData();
    const confirmed = history.events.at(-1);
    assert.equal(confirmed.winners[0].entryDisplayName, name);
    validateFairnessExport(history);
  });
}

for (const mode of ['ordinary', 'event-only', 'claimed']) {
  test(`A draw (${mode}) keeps its profile even when a profile switch, import or clear is requested`, async (t) => {
    const store = new InMemoryFairnessStore();
    if (mode === 'event-only') store.reserve = undefined;
    const owner = new FairnessCoordinator({ store });
    t.after(() => owner.dispose());
    owner.setCurrentParticipantInputs(request.participantInputs);
    await owner.setEnabled(true);
    const target = await owner.createProfile('Later');
    const previous = await owner.exportData();
    const draw =
      mode === 'ordinary'
        ? await owner.prepareUnconstrainedDraw(request)
        : await owner.prepareDraw(request, owner.beginStart());
    await assert.rejects(owner.selectProfile(target.id), { name: 'FairnessStateBusyError' });
    await assert.rejects(owner.importData(previous), { name: 'FairnessStateBusyError' });
    await assert.rejects(owner.clearData(), { name: 'FairnessStateBusyError' });
    assert.equal((await store.loadProfiles()).length, 2);
    assert.equal(owner.getActiveProfileId(), 'default');
    assert.equal(
      (await owner.confirmDraw(draw.drawId, [0], mode === 'ordinary' ? null : draw.operationToken)).confirmed,
      true
    );
    await owner.selectProfile(target.id);
    assert.equal((await store.load('default')).at(-1).type, 'drawConfirmed');
    assert.deepEqual(await store.load(target.id), []);
  });
}

test('rejected local policy changes during a claimed draw cannot cancel the valid result', async (t) => {
  const store = new InMemoryFairnessStore();
  const owner = new FairnessCoordinator({ store });
  t.after(() => owner.dispose());
  owner.setCurrentParticipantInputs(request.participantInputs);
  await owner.setEnabled(true);
  const draw = await owner.prepareDraw(request, owner.beginStart());
  const id = draw.event.entries[0].memberIds[0];
  for (const edit of [
    () => owner.setParticipantExcluded(id, true),
    () => owner.renameParticipant(id, 'Charlie'),
    () => owner.addParticipant('Dave'),
    () => owner.setParticipantActive(id, false),
    () => owner.startNewEpoch(),
    () => owner.voidDraw(draw.drawId),
  ]) {
    await assert.rejects(edit(), { name: 'FairnessStateBusyError' });
    assert.equal(owner.isStartCurrent(draw.operationToken), true);
  }
  assert.equal((await owner.confirmDraw(draw.drawId, [0], draw.operationToken)).confirmed, true);
  validateFairnessExport(await owner.exportData());
});
