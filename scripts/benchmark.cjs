const assert = require('node:assert/strict');
const { IDBFactory } = require('fake-indexeddb');
const { loadTypeScriptModule: load } = require('../test/load-typescript.cjs');
const { stages } = load('src/data/maps.ts');
const { RaceSimulation } = load('src/raceSimulation.ts');
const { getMarbleSpawnLayout } = load('src/utils/marbleSpawn.ts');
const { FairnessCoordinator } = load('src/fairnessCoordinator.ts');
const { IndexedDbFairnessStore } = load('src/fairnessStore.ts');

async function median(run) {
  await run();
  const times = [];
  for (let i = 0; i < 5; i++) times.push(await run());
  return Number(times.sort((a, b) => a - b)[2].toFixed(2));
}

async function measurePhysics(count, captureRenderState) {
  const stage = stages[0];
  const positions = getMarbleSpawnLayout(count, stage.spawn).positions;
  const callbacks = { onImpact() {}, onFinish() {}, afterStep: () => 1, onStepComplete() {}, captureRenderState };
  return median(async () => {
    const simulation = new RaceSimulation(undefined, `bench${count}`);
    await simulation.init();
    try {
      simulation.loadStage(stage);
      simulation.replaceMarbles([{ name: 'N', count, weight: 0.85 }], count, positions);
      simulation.start();
      const start = performance.now();
      for (let frame = 0; frame < 50; frame++) simulation.advance(80, 1, 1, callbacks);
      const elapsed = performance.now() - start;
      assert.equal(simulation.getPhysicsTick(), 400);
      return elapsed;
    } finally {
      simulation.dispose();
    }
  });
}

async function measureRoster(count) {
  const store = new IndexedDbFairnessStore();
  const coordinator = new FairnessCoordinator({ store });
  try {
    const names = Array.from({ length: count }, (_, i) => `P${i}`);
    coordinator.setCurrentParticipantInputs(names);
    await coordinator.setEnabled(true);
    const elapsed = await median(async () => {
      const start = performance.now();
      await coordinator.syncCurrentParticipants(names);
      return performance.now() - start;
    });
    assert.equal((await coordinator.getState()).participants.length, count);
    return elapsed;
  } finally {
    await coordinator.dispose();
    store.close();
  }
}

async function main() {
  // Load the installed WASM file from disk and isolate storage from user data.
  globalThis.fetch = undefined;
  globalThis.indexedDB = new IDBFactory();
  const rows = [];
  for (const count of [10, 100, 500]) {
    rows.push({
      marbles: count,
      headlessMs: await measurePhysics(count, false),
      withSnapshotsMs: await measurePhysics(count, true),
    });
  }
  console.log('400 fixed physics steps, median of 5 runs after warmup (ms)');
  console.table(rows);
  console.log('Repeated roster sync, 1000 participants, fake-indexeddb (ms)', await measureRoster(1000));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
