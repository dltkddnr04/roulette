const assert = require('node:assert/strict');
const test = require('node:test');
const { IDBFactory } = require('fake-indexeddb');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { IndexedDbFairnessStore, InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { FairnessJournal, loadHistorySnapshot } = load('src/fairness/journal.ts');
const { projectFairnessEvents } = load('src/fairness.ts');
const { SerialOperations } = load('src/fairness/synchronization.ts');

const epoch = (id) => ({ version: 2, eventId: id, timestamp: 1, type: 'epochStarted', epochId: id });
const participant = (id) => ({
  version: 2,
  eventId: id,
  timestamp: 2,
  type: 'participantDiscovered',
  participantId: id,
  displayName: id,
  active: true,
  excluded: false,
});

test('one IndexedDB read returns a self-consistent profile and stamp under concurrent commits', async () => {
  globalThis.indexedDB = new IDBFactory();
  const store = new IndexedDbFairnessStore();
  const peer = new IndexedDbFairnessStore();
  await store.append(epoch('start'));
  const operations = [];
  for (let i = 1; i <= 24; i++) {
    operations.push(peer.append(participant(String(i))));
    operations.push(
      loadHistorySnapshot(store, 'default').then(({ events, historyStamp }) => {
        assert.equal(events.length, historyStamp.eventCount);
        assert.equal(events.at(-1).eventId, historyStamp.tailEventId);
        assert.equal(historyStamp.revision, events.length);
      })
    );
  }
  await Promise.all(operations);
  const journal = new FairnessJournal();
  journal.install(await loadHistorySnapshot(store, 'default'));
  assert.equal(journal.events.length, 25);
  assert.equal(await journal.changes(store, 'default'), null);
  store.close();
  peer.close();
});

test('legacy snapshot retries discard torn reads and stop after bounded contention', async () => {
  let revision = 0;
  let reads = 0;
  const legacy = {
    loadHistoryStamp: async () => ({ revision, eventCount: 1, tailEventId: 'start' }),
    load: async () => {
      const prior = revision;
      if (++reads < 3) revision++;
      return [epoch(`e${prior}`)];
    },
  };
  const stable = await loadHistorySnapshot(legacy, 'default');
  assert.equal(reads, 3);
  assert.equal(stable.events[0].epochId, 'e2');
  legacy.load = async () => {
    revision++;
    return [];
  };
  await assert.rejects(loadHistorySnapshot(legacy, 'default'), /changed while loading/);
});

test('journal never installs an old in-flight read over a newer local commit', async () => {
  const store = new InMemoryFairnessStore();
  const journal = new FairnessJournal();
  journal.install(await loadHistorySnapshot(store, 'default'));
  await store.append(epoch('one'));
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const original = store.loadHistoryStamp.bind(store);
  store.loadHistoryStamp = async (...args) => {
    const value = await original(...args);
    await gate;
    return value;
  };
  const stale = journal.changes(store, 'default');
  await journal.append(store, 'default', [epoch('two')]);
  release();
  assert.equal(await stale, null);
  assert.equal(journal.projection.currentEpochId, 'two');
});

test('failed append and duplicate event IDs leave the incremental journal unchanged', async () => {
  const journal = new FairnessJournal();
  const store = new InMemoryFairnessStore();
  await journal.append(store, 'default', [epoch('first'), participant('participant')]);
  await assert.rejects(journal.append(store, 'default', [epoch('second'), epoch('second')]), /already exists/);
  await assert.rejects(
    journal.append(
      {
        append: async () => {
          throw new Error('full');
        },
      },
      'default',
      [epoch('another')]
    ),
    /full/
  );
  assert.deepEqual(journal.events, await store.load());
  assert.deepEqual(journal.projection, projectFairnessEvents(await store.load()));
});

test('a failed local write cannot poison later operations or make the idle barrier reject', async () => {
  const queue = new SerialOperations();
  const observed = [];
  const failed = queue.run(async () => {
    observed.push('first');
    throw new Error('failed');
  });
  const later = queue.run(async () => {
    observed.push('second');
    return 2;
  });
  await assert.rejects(failed, /failed/);
  await queue.idle;
  assert.equal(await later, 2);
  assert.deepEqual(observed, ['first', 'second']);
});
