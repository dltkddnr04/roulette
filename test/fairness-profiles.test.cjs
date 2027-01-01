const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { FairnessCoordinator } = load('src/fairnessCoordinator.ts');
const { ProfileDirectory } = load('src/fairness/profiles.ts');

test('late metadata reads cannot undo a completed profile rename', async () => {
  const store = new InMemoryFairnessStore();
  const directory = new ProfileDirectory(
    store,
    () => 1,
    () => 'id'
  );
  await directory.initialize();
  const profile = await directory.create('My roster');
  const stale = await store.loadProfiles();
  const waiting = Promise.withResolvers();
  const read = store.loadProfiles.bind(store);
  store.loadProfiles = () => {
    store.loadProfiles = read;
    return waiting.promise;
  };
  const refresh = directory.refresh();
  await directory.rename(profile.id, 'Current roster');
  waiting.resolve(stale);
  assert.equal(await refresh, false);
  assert.equal(directory.profiles.find((item) => item.id === profile.id).name, 'Current roster');
});

test('creating, selecting and copying profiles keeps identity private and rejects duplicate names under the lock', async () => {
  const store = new InMemoryFairnessStore();
  const coordinator = new FairnessCoordinator({ store });
  const results = await Promise.allSettled([
    coordinator.createProfile('  Archive '),
    coordinator.createProfile('ARCHIVE'),
  ]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  assert.match(results.find((item) => item.status === 'rejected').reason.message, /already in use/);
  const { value: created } = results.find((item) => item.status === 'fulfilled');
  const id = created.id;
  created.id = 'changed';
  created.name = 'changed';
  await coordinator.selectProfile(id);
  assert.equal(coordinator.getActiveProfileId(), id);
  await assert.rejects(coordinator.selectProfile('missing'), /not found/);
  assert.equal(coordinator.getActiveProfileId(), id);
  await coordinator.dispose();
});

test('an active claim keeps its profile until the terminal transaction finishes', async () => {
  const store = new InMemoryFairnessStore();
  const owner = new FairnessCoordinator({ store });
  owner.setCurrentParticipantInputs(['A', 'B']);
  await owner.setEnabled(true);
  const target = await owner.createProfile('Next');
  const request = {
    stage: load('src/data/maps.ts').stages[0],
    mapIndex: 0,
    participantInputs: ['A', 'B'],
    winnerRange: { start: 0, end: 0 },
    skillsEnabled: false,
    currentSeed: 1,
  };
  const active = await owner.prepareDraw(request, owner.beginStart());
  await assert.rejects(owner.selectProfile(target.id), { name: 'FairnessStateBusyError' });
  await owner.cancelDraw(active.drawId);
  await owner.selectProfile(target.id);
  assert.deepEqual(await store.load(target.id), []);
  assert.equal((await store.load()).at(-1).type, 'drawCancelled');
  await owner.dispose();
});

test('an empty first read in a late tab cannot overwrite the default profile renamed by another tab', async (t) => {
  const { IDBFactory } = require('fake-indexeddb');
  const { IndexedDbFairnessStore } = load('src/fairnessStore.ts');
  globalThis.indexedDB = new IDBFactory();
  const first = new IndexedDbFairnessStore();
  const late = new IndexedDbFairnessStore();
  t.after(() => {
    first.close();
    late.close();
  });
  const read = late.request.bind(late);
  const paused = Promise.withResolvers();
  const release = Promise.withResolvers();
  late.request = async (...args) => {
    const rows = await read(...args);
    if (args[0] === 'readonly' && args[2] === 'profiles' && rows.length === 0) {
      paused.resolve();
      await release.promise;
    }
    return rows;
  };
  const pending = late.loadProfiles();
  await paused.promise;
  const [profile] = await first.loadProfiles();
  const renamed = { ...profile, name: 'League', updatedAt: profile.updatedAt + 5 };
  await first.saveProfile(renamed);
  release.resolve();
  assert.deepEqual(await pending, [renamed]);
  assert.deepEqual(await first.loadProfiles(), [renamed]);
});
