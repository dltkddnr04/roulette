const assert = require('node:assert/strict');
const test = require('node:test');
const { IDBFactory, IDBObjectStore } = require('fake-indexeddb');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { IndexedDbFairnessStore } = loadTypeScriptModule('src/fairnessStore.ts');

const base = (type, id) => ({ version: 2, type, eventId: id, timestamp: 1 });
const epoch = (id) => ({ ...base('epochStarted', id), epochId: id });
const participant = (id) => ({
  ...base('participantDiscovered', id),
  participantId: id,
  displayName: id,
  active: true,
  excluded: false,
});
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
const confirmed = () => ({
  ...base('drawConfirmed', 'confirmed'),
  drawId: 'draw',
  winners: [
    { entryId: 'entry', entryDisplayName: 'A', marbleId: 0, members: [{ participantId: 'A', displayName: 'A' }] },
  ],
});
const reservation = (profileId = 'default') => ({
  profileId,
  reservationId: 'reservation',
  drawId: 'draw',
  key: 'key',
  seed: 'seed',
  winnerMarbleIds: [0],
  winnerEntryIds: ['entry'],
  rulesetVersion: 1,
  state: 'claimed',
  draft: {},
});

function fresh() {
  globalThis.indexedDB = new IDBFactory();
  return new IndexedDbFairnessStore();
}

function rawDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('marble-roulette-fairness-v1', 3);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function writeRaw(database, write) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('events', 'readwrite');
    write(transaction.objectStore('events'));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

test('summaries track concurrent appends, replacement and clearing independently by profile', async () => {
  const store = fresh();
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 0, eventCount: 0, tailEventId: null });
  await Promise.all(Array.from({ length: 30 }, (_, i) => store.append(epoch(`e${i}`), i % 2 ? 'other' : 'default')));
  for (const profile of ['default', 'other']) {
    const events = await store.load(profile);
    assert.deepEqual(await store.loadHistoryStamp(profile), {
      revision: 15,
      eventCount: 15,
      tailEventId: events.at(-1).eventId,
    });
  }
  await store.replace([epoch('replacement')], 'other');
  assert.deepEqual(await store.loadHistoryStamp('other'), { revision: 16, eventCount: 1, tailEventId: 'replacement' });
  await store.clear('default');
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 16, eventCount: 0, tailEventId: null });
  assert.deepEqual(await store.loadHistoryStamp('other'), { revision: 16, eventCount: 1, tailEventId: 'replacement' });
});

test('legacy metadata and older writers rebuild without changing revision', async () => {
  const store = fresh();
  await store.append(epoch('initial'));
  const database = await rawDatabase();
  await writeRaw(database, (events) => {
    events.put({ sequence: -1, kind: 'history-metadata', revision: 7 });
    events.add({ event: epoch('legacy-default') });
    events.add({ event: epoch('legacy-other'), profileId: 'other' });
  });
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 7, eventCount: 2, tailEventId: 'legacy-default' });
  assert.deepEqual(await store.loadHistoryStamp('other'), { revision: 0, eventCount: 1, tailEventId: 'legacy-other' });
  await store.append(epoch('other-next'), 'other');
  assert.equal((await store.loadHistoryStamp()).revision, 7);
  // A v3 tab using the old writer drops summaries when it updates metadata.
  await writeRaw(database, (events) => {
    events.put({ sequence: -1, kind: 'history-metadata', revision: 8, revisions: { default: 8, other: 1 } });
    events.add({ event: epoch('old-tab') });
  });
  const [stamp] = await Promise.all([store.loadHistoryStamp(), store.append(epoch('new-tab'))]);
  assert.ok(stamp.revision === 8 || stamp.revision === 9);
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 9, eventCount: 4, tailEventId: 'new-tab' });
  assert.deepEqual(await store.loadHistoryStamp('other'), { revision: 1, eventCount: 2, tailEventId: 'other-next' });
  database.close();
});

test('normal stamp reads and appends avoid scanning the event store', async () => {
  const store = fresh();
  await store.append(epoch('first'));
  const original = IDBObjectStore.prototype.getAll;
  let scans = 0;
  IDBObjectStore.prototype.getAll = function (...args) {
    if (this.name === 'events') scans++;
    return original.apply(this, args);
  };
  try {
    await store.loadHistoryStamp();
    await store.append(epoch('second'));
    await store.loadHistoryStamp();
    assert.equal(scans, 0);
  } finally {
    IDBObjectStore.prototype.getAll = original;
  }
});

test('first write to another profile preserves the legacy default revision', async () => {
  const store = fresh();
  await store.append(epoch('default-event'));
  const database = await rawDatabase();
  await writeRaw(database, (events) => events.put({ sequence: -1, kind: 'history-metadata', revision: 12 }));
  await store.append(epoch('other-event'), 'other');
  assert.deepEqual(await store.loadHistoryStamp(), {
    revision: 12,
    eventCount: 1,
    tailEventId: 'default-event',
  });
  assert.deepEqual(await store.loadHistoryStamp('other'), {
    revision: 1,
    eventCount: 1,
    tailEventId: 'other-event',
  });
  database.close();
});

test('profile IDs matching object prototype keys remain isolated', async () => {
  const store = fresh();
  await store.append(epoch('prototype-event'), '__proto__');
  await store.append(epoch('constructor-event'), 'constructor');
  assert.deepEqual(await store.loadHistoryStamp('__proto__'), {
    revision: 1,
    eventCount: 1,
    tailEventId: 'prototype-event',
  });
  assert.deepEqual(await store.loadHistoryStamp('constructor'), {
    revision: 1,
    eventCount: 1,
    tailEventId: 'constructor-event',
  });
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 0, eventCount: 0, tailEventId: null });
});

test('finalization and recovery atomically count only the appended events', async () => {
  for (const mode of ['finalize', 'recover-pair', 'recover-terminal']) {
    const store = fresh();
    await store.replace(
      [epoch('epoch'), participant('A'), ...(mode === 'recover-terminal' ? [prepared()] : [])],
      'other'
    );
    await store.reserve(reservation('other'));
    if (mode === 'finalize') await store.finalizeReservation('reservation', prepared(), confirmed());
    else await store.recoverClaimedReservation('reservation', mode === 'recover-pair' ? prepared() : null, cancelled());
    const count = 4;
    const tail = mode === 'finalize' ? 'confirmed' : 'cancelled';
    assert.deepEqual(await store.loadHistoryStamp('other'), { revision: 2, eventCount: count, tailEventId: tail });
    assert.deepEqual(await store.loadHistoryStamp(), { revision: 0, eventCount: 0, tailEventId: null });
    assert.equal((await store.loadReservations('other')).length, 0);
    assert.equal((await store.load('other')).length, count);
  }
});

test('reservation migration scans before adding the prepared and terminal events', async () => {
  const store = fresh();
  await store.replace([epoch('epoch'), participant('A')]);
  const database = await rawDatabase();
  await writeRaw(database, (events) => events.put({ sequence: -1, kind: 'history-metadata', revision: 1 }));
  await store.reserve(reservation());
  await store.finalizeReservation('reservation', prepared(), confirmed());
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 2, eventCount: 4, tailEventId: 'confirmed' });
  database.close();
});

test('batch appends advance a single revision, validate before writing, and roll back on failure', async () => {
  const store = fresh();
  await store.appendMany([epoch('epoch'), participant('A'), participant('B')]);
  const stamp = { revision: 1, eventCount: 3, tailEventId: 'B' };
  assert.deepEqual(await store.loadHistoryStamp(), stamp);
  await store.appendMany([]);
  await assert.rejects(store.appendMany([participant('C'), { ...participant('D'), active: 'bad' }]));
  assert.deepEqual(await store.loadHistoryStamp(), stamp);
  assert.deepEqual(
    (await store.load()).map((e) => e.eventId),
    ['epoch', 'A', 'B']
  );
});

test('a failed profile creation leaves the previous profile and history untouched', async () => {
  const store = fresh();
  const profile = { id: 'new', name: 'New', createdAt: 1, updatedAt: 1 };
  await store.createProfileWithEvents(profile, [epoch('one'), participant('Alice')]);
  await assert.rejects(store.createProfileWithEvents({ ...profile, name: 'Other' }, [epoch('two')]));
  assert.deepEqual(
    (await store.loadProfiles()).find((p) => p.id === 'new'),
    profile
  );
  assert.deepEqual(
    (await store.load('new')).map((e) => e.eventId),
    ['one', 'Alice']
  );
  assert.deepEqual(await store.loadHistoryStamp('new'), { revision: 1, eventCount: 2, tailEventId: 'Alice' });
  await assert.rejects(store.createProfileWithEvents({ ...profile, id: 'broken' }, [{}]));
  assert.equal(
    (await store.loadProfiles()).some((p) => p.id === 'broken'),
    false
  );
});

test('history summaries defer roster copies without exposing mutable details or live outcomes', () => {
  const { createFairnessState, projectFairnessEvents, applyFairnessEvent } = loadTypeScriptModule('src/fairness.ts');
  const projection = projectFairnessEvents([epoch('epoch'), participant('A'), prepared()]);
  const options = { enabled: true, available: true, activeProfileId: 'default', profiles: [], mode: 'complete' };
  const original = createFairnessState(projection, options);
  const draw = projection.draws[0];
  let reads = 0;
  for (const key of ['members', 'entries', 'rawParticipantInputs']) {
    draw[key] = new Proxy(draw[key], {
      get(target, key) {
        if (key === '0') reads++;
        return Reflect.get(target, key);
      },
    });
    assert.equal(Object.getOwnPropertyDescriptor(original.recentDraws[0], key).get, undefined);
  }
  const view = createFairnessState(projection, { ...options, deferDrawDetails: true });
  const row = view.recentDraws[0];
  assert.equal(row.entryCount, 1);
  assert.equal(row.memberCount, 1);
  assert.equal(reads, 0);
  assert.deepEqual(row.rawParticipantInputs, ['A']);
  assert.equal(reads, 1);
  applyFairnessEvent(projection, confirmed());
  assert.equal(draw.status, 'confirmed');
  assert.equal(row.status, 'prepared');
  assert.deepEqual(structuredClone(view), original);
  const afterOpen = reads;
  row.entries[0].memberIds.push('changed');
  row.entries[0].marbleIds.push(99);
  row.members[0].displayName = 'changed';
  row.rawParticipantInputs.length = 0;
  assert.equal(reads, afterOpen);
  assert.deepEqual(draw.entries, original.recentDraws[0].entries);
  assert.deepEqual(draw.members, original.recentDraws[0].members);
  assert.deepEqual(draw.rawParticipantInputs, ['A']);
});

test('a roster is persisted in one batch and unchanged views do not scan history', async () => {
  const { FairnessCoordinator } = loadTypeScriptModule('src/fairnessCoordinator.ts');
  const store = fresh();
  const coordinator = new FairnessCoordinator({ store });
  const inputs = Array.from({ length: 1000 }, (_, i) => `P${i}`);
  coordinator.setCurrentParticipantInputs(inputs);
  await coordinator.setEnabled(true);
  let reads = 0;
  const load = store.load.bind(store);
  store.load = async (...args) => {
    reads++;
    return load(...args);
  };
  const first = await coordinator.getState();
  assert.equal(first.participants.length, 1000);
  assert.equal((await store.loadHistoryStamp()).revision, 2);
  assert.equal((await store.loadHistoryStamp()).eventCount, 1001);
  await coordinator.getState();
  assert.equal(reads, 0);
  const reloaded = new FairnessCoordinator({ store });
  assert.deepEqual((await reloaded.getState()).participants, first.participants);
});

test('profile duplication, concurrent switches and import retain the intended event stream', async () => {
  const { FairnessCoordinator } = loadTypeScriptModule('src/fairnessCoordinator.ts');
  const store = fresh();
  const coordinator = new FairnessCoordinator({ store });
  coordinator.setCurrentParticipantInputs(['A+B', 'C']);
  await coordinator.setEnabled(true);
  const source = await coordinator.getState();
  await coordinator.setParticipantExcluded(source.participants[1].id, true);
  const copy = await coordinator.duplicateProfile(source.activeProfileId, 'Copy');
  const blank = await coordinator.createProfile('Empty');
  await Promise.all([coordinator.selectProfile(copy.id), coordinator.selectProfile(blank.id)]);
  const empty = await coordinator.getState();
  assert.equal(empty.activeProfileId, blank.id);
  assert.deepEqual(empty.participants, []);
  await coordinator.selectProfile(copy.id);
  const copied = await coordinator.getState();
  assert.deepEqual(
    copied.participants.map((p) => p.displayName),
    ['A', 'B', 'C']
  );
  assert.equal(copied.participants[1].excluded, true);
  assert.notEqual(copied.participants[0].id, source.participants[0].id);
  assert.equal((await store.loadHistoryStamp(copy.id)).revision, 1);
  const data = await coordinator.exportData();
  await coordinator.importData(data);
  const imported = await coordinator.getState();
  assert.notEqual(imported.activeProfileId, copy.id);
  assert.deepEqual(imported.participants, copied.participants);
  assert.deepEqual((await coordinator.exportData()).events, data.events);
});

test('stores without revision stamps still detect a replaced event with the same ID', async () => {
  const { FairnessCoordinator } = loadTypeScriptModule('src/fairnessCoordinator.ts');
  const { InMemoryFairnessStore } = loadTypeScriptModule('src/fairnessStore.ts');
  const store = new InMemoryFairnessStore([epoch('one'), participant('A')]);
  store.loadHistoryStamp = undefined;
  const coordinator = new FairnessCoordinator({ store });
  assert.equal((await coordinator.getState()).participants[0].displayName, 'A');
  await store.replace([epoch('one'), { ...participant('A'), displayName: 'Changed' }]);
  assert.equal((await coordinator.getState()).participants[0].displayName, 'Changed');
});

function watchHistoryReads(t) {
  const originalRange = globalThis.IDBKeyRange;
  globalThis.IDBKeyRange = require('fake-indexeddb').IDBKeyRange;
  const originalRead = IDBObjectStore.prototype.getAll;
  const results = [];
  IDBObjectStore.prototype.getAll = function (...args) {
    const request = originalRead.apply(this, args);
    if (this.name === 'events') {
      request.addEventListener('success', () => results.push(request.result.length));
    }
    return request;
  };
  t.after(() => {
    IDBObjectStore.prototype.getAll = originalRead;
    if (originalRange) globalThis.IDBKeyRange = originalRange;
    else delete globalThis.IDBKeyRange;
  });
  return results;
}

test('bounded history reads preserve order across gaps, old metadata, concurrent appends and replacements', async (t) => {
  const store = fresh();
  t.after(() => store.close());
  const results = watchHistoryReads(t);
  await store.loadHistoryStamp();
  const db = await rawDatabase();
  t.after(() => db.close());
  const left = Array.from({ length: 640 }, (_, i) => epoch(`A${i}`));
  const right = left.map((_, i) => epoch(`B${i}`));
  await writeRaw(db, (table) => {
    table.put({ sequence: -1, kind: 'history-metadata', revision: 10 });
    for (let i = 0; i < left.length; i++) {
      table.put({ sequence: 5 * i + 1, event: left[i] });
      table.put({ sequence: 5 * i + 2, event: right[i], profileId: 'other' });
    }
  });
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 10, eventCount: 640, tailEventId: 'A639' });
  const later = epoch('later');
  const [snapshot] = await Promise.all([store.loadHistorySnapshot(), store.append(later)]);
  assert.ok([640, 641].includes(snapshot.events.length));
  assert.deepEqual(snapshot.events, snapshot.events.length === 640 ? left : [...left, later]);
  assert.deepEqual(snapshot.historyStamp, {
    revision: snapshot.events.length === 640 ? 10 : 11,
    eventCount: snapshot.events.length,
    tailEventId: snapshot.events.at(-1).eventId,
  });
  assert.deepEqual(await store.load('other'), right);
  await store.replace([epoch('new')]);
  assert.deepEqual(await store.load(), [epoch('new')]);
  assert.deepEqual(await store.load('other'), right);
  await store.clear('other');
  assert.deepEqual(await store.load('other'), []);
  assert.deepEqual(await store.load(), [epoch('new')]);
  assert.ok(results.length > 10);
  assert.ok(Math.max(...results) <= 256, `unbounded batch: ${Math.max(...results)}`);
});

test('history validation spans page boundaries and is scoped to the requested profile', async (t) => {
  const store = fresh();
  t.after(() => store.close());
  const results = watchHistoryReads(t);
  const valid = Array.from({ length: 512 }, (_, i) => epoch(`E${i}`));
  await store.appendMany(valid);
  await store.appendMany([...valid, valid[0]], 'repeated');
  assert.deepEqual(await store.load(), valid);
  await assert.rejects(store.load('repeated'), /eventId must be unique/);
  await store.replace([epoch('repaired')], 'repeated');
  assert.deepEqual(await store.load('repeated'), [epoch('repaired')]);
  assert.deepEqual(await store.load(), valid);
  assert.ok(Math.max(...results) <= 256);
});

test('profile bounds skip unrelated events, include later appends, and tolerate interleaving', async (t) => {
  const results = watchHistoryReads(t);
  const store = fresh();
  t.after(() => store.close());
  const left = Array.from({ length: 300 }, (_, i) => epoch(`left-${i}`));
  const right = Array.from({ length: 360 }, (_, i) => epoch(`right-${i}`));
  await store.appendMany(left);
  await store.appendMany(right, '__proto__');
  for (const [id, events] of [
    ['default', left],
    ['__proto__', right],
  ]) {
    results.length = 0;
    assert.deepEqual(await store.load(id), events);
    assert.equal(
      results.reduce((sum, length) => sum + length, 0),
      events.length
    );
  }
  const one = epoch('late-left');
  await store.append(one);
  assert.deepEqual(await store.load(), [...left, one]);
  await store.replace([one]);
  results.length = 0;
  assert.deepEqual(await store.load(), [one]);
  assert.deepEqual(results, [1]);
  assert.deepEqual(await store.load('__proto__'), right);
  assert.deepEqual(await store.loadHistoryStamp(), { revision: 3, eventCount: 1, tailEventId: 'late-left' });
});

test('missing or inconsistent optional profile bounds fall back to the complete log', async (t) => {
  watchHistoryReads(t);
  const store = fresh();
  t.after(() => store.close());
  const events = [epoch('one'), epoch('two'), epoch('three')];
  await store.appendMany(events);
  const db = await rawDatabase();
  t.after(() => db.close());
  for (const bounds of [{ first: 2, last: 3 }, { first: 3, last: 1 }, { first: NaN, last: 99 }, undefined]) {
    await writeRaw(db, (table) => {
      const read = table.get(-1);
      read.onsuccess = () => table.put({ ...read.result, bounds: { default: bounds } });
    });
    assert.deepEqual(await store.load(), events);
  }
  const late = epoch('appended');
  await store.append(late);
  assert.deepEqual(await store.load(), [...events, late]);
});
