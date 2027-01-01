const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { stages } = load('src/data/maps.ts');
const { FairnessCoordinator } = load('src/fairnessCoordinator.ts');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { validateFairnessExport } = load('src/fairness.ts');
const { Roulette } = load('src/roulette.ts');
const { RoundHistory } = load('src/roulette/roundHistory.ts');
const { roundRequest } = load('src/roulette/roundSetup.ts');

async function fixture(t) {
  const store = new InMemoryFairnessStore();
  const coordinator = new FairnessCoordinator({ store });
  t.after(() => coordinator.dispose());
  const inputs = ['Alice', 'Bob'];
  coordinator.setCurrentParticipantInputs(inputs);
  await coordinator.setEnabled(true);
  const calls = [];
  const session = {
    isInitialized: true,
    currentStage: stages[0],
    roundState: 'ready',
    generation: 0,
    mode: 'random',
    getCount: () => 2,
    getParticipantInputs: () => inputs.slice(),
    getWinnerRange: () => ({ start: 0, end: 0 }),
    getSkillsEnabled: () => false,
    getSeed: () => 'race',
    getNextRoundSeed: () => 'race',
    getSeedMode() {
      return this.mode;
    },
    setSeed(seed) {
      assert.equal(seed, 'race');
      this.mode = 'explicit';
    },
    setRandomSeedMode() {
      this.mode = 'random';
    },
    rebuildAuthoritativeRoundForCurrentParticipants() {
      return { center: { x: 0, y: 0 }, width: 10, height: 10 };
    },
    prepareStart() {
      this.roundState = 'running';
      return ++this.generation;
    },
    isRunning(generation) {
      return this.roundState === 'running' && generation === this.generation;
    },
    cancelPreparedStart(generation) {
      assert.equal(generation, this.generation);
      this.roundState = 'ready';
    },
    activate(generation) {
      calls.push(['active', generation]);
      return true;
    },
  };
  const game = Object.create(Roulette.prototype);
  Object.assign(game, {
    _fairnessCoordinator: coordinator,
    _roundSession: session,
    _roundHistory: new RoundHistory(coordinator),
    _pendingReplayRuleset: null,
    _sharedPreparedRound: null,
    _recordingStopTimer: null,
    _allowPersistedFairnessReservationSeed: false,
    _standby: { token: 0, matchesReady: () => false, waitFor: () => null, adopt: () => null, invalidate() {} },
    _presentationEffects: { clear() {} },
    _camera: { initializePosition() {}, startFollowingMarbles() {} },
    dispatchEvent: (event) => calls.push(event.type),
    exportReplay: () => ({ seed: session.getSeed() }),
  });
  return { game, session, coordinator, store, calls };
}

function fail() {
  throw new Error('injected start failure');
}

for (const step of ['standby', 'rebuild', 'camera', 'prepare', 'activate', 'replay']) {
  test(`a failure at ${step} settles the claim and leaves the next Fair race usable`, async (t) => {
    const { game, session, coordinator, store, calls } = await fixture(t);
    const [owner, key] = {
      standby: [game._standby, 'waitFor'],
      rebuild: [session, 'rebuildAuthoritativeRoundForCurrentParticipants'],
      camera: [game._camera, 'initializePosition'],
      prepare: [session, 'prepareStart'],
      activate: [session, 'activate'],
      replay: [game, 'exportReplay'],
    }[step];
    const previous = owner[key];
    owner[key] = step === 'standby' ? async () => fail() : fail;
    if (step === 'replay') assert.equal(await game.prepareRoundForSharedStart(), null);
    else await game.start();
    await game._roundHistory.drain();
    assert.equal(session.roundState, 'ready');
    assert.equal(session.mode, 'random');
    assert.ok(calls.includes('startcancelled'));
    assert.deepEqual(await store.loadReservations(), []);
    const history = await coordinator.exportData();
    validateFairnessExport(history);
    assert.equal(history.events.at(-1).type, 'drawCancelled');
    owner[key] = previous;
    await game.start();
    assert.equal(session.roundState, 'running');
    assert.equal(calls.filter((x) => x[0] === 'active').length, 1);
    await game._roundHistory.cancel('test end');
  });
}

test('competing shared/local starts cannot take a second claim during a standby wait', async (t) => {
  const { game, coordinator, store, calls } = await fixture(t);
  const work = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  game._standby.waitFor = () => {
    waiting.resolve();
    return work.promise;
  };
  const first = game.start();
  await waiting.promise;
  assert.equal(game.start(), first);
  assert.equal(await game.prepareRoundForSharedStart(), null);
  assert.equal((await store.loadReservations()).filter((r) => r.state === 'claimed').length, 1);
  coordinator.invalidateStart();
  work.resolve();
  await first;
  assert.deepEqual(await store.loadReservations(), []);
  assert.equal(calls.filter((x) => x[0] === 'active').length, 0);
  assert.equal((await coordinator.exportData()).events.at(-1).type, 'drawCancelled');
});

test('a deferred activation failure informs the host and releases the claim', async (t) => {
  const { game, session, store } = await fixture(t);
  const pending = await game.prepareRoundForSharedStart();
  session.activate = fail;
  assert.equal(game.activatePreparedRound(pending.token), false);
  assert.equal(game.activatePreparedRound(pending.token), false);
  await game._roundHistory.drain();
  assert.deepEqual(await store.loadReservations(), []);
  assert.equal(session.roundState, 'ready');
});

test('a cancelled asynchronous recorder cannot activate a replacement generation', async (t) => {
  const { game, session, calls } = await fixture(t);
  const recording = Promise.withResolvers();
  game._autoRecording = true;
  game.startRecording = () => recording.promise;
  await game.start();
  await game._roundHistory.cancel('reset');
  session.cancelPreparedStart(session.generation);
  game._autoRecording = false;
  await game.start();
  recording.resolve();
  await recording.promise;
  assert.deepEqual(
    calls.filter((x) => x[0] === 'active'),
    [['active', 2]]
  );
  await game._roundHistory.cancel('test end');
});

test('ordinary history never consumes a next-round seed', async (t) => {
  const { session } = await fixture(t);
  session.getNextRoundSeed = fail;
  assert.equal(roundRequest(session).currentSeed, 'race');
  assert.throws(() => roundRequest(session, false), /injected/);
});

test('a policy failure or a superseded storage response never starts an ordinary draw', async (t) => {
  const { game, coordinator, calls } = await fixture(t);
  coordinator.prepareDraw = async () => fail();
  await game.start();
  coordinator.getState = async () => {
    coordinator.invalidateStart();
    return { available: false };
  };
  await game.start();
  assert.equal(calls.filter((x) => x[0] === 'active').length, 0);
});
