const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { RoundSession } = loadTypeScriptModule('src/roundSession.ts');

const stage = {
  title: 'disposal',
  finish: { y: 20 },
  camera: { zoomTriggerY: 10 },
  spawn: {
    origin: { x: 10, y: 1 },
    maxColumns: 10,
    columnSpacing: 0.6,
    rowSpacing: 1,
    maxUnshiftedRows: 5,
  },
  entities: [],
};

test('disposing during initialization prevents a late world from being created', async () => {
  const fetch = globalThis.fetch;
  const log = console.log;
  globalThis.fetch = undefined;
  console.log = () => {};
  const session = new RoundSession();
  try {
    const initialization = session.init();
    session.dispose();
    await initialization;
    session.dispose();
    session.markReady();
    session.loadStage(stage);
    assert.equal(session.isInitialized, false);
    assert.equal(session.currentStage, null);
    assert.equal(session.prepareStart(), null);
    assert.equal(session.simulation.physics.world, undefined);
  } finally {
    session.dispose();
    globalThis.fetch = fetch;
    console.log = log;
  }
});

test('disposing cancels standby preparation and deferred cleanup without reactivation', async () => {
  const fetch = globalThis.fetch;
  const log = console.log;
  globalThis.fetch = undefined;
  console.log = () => {};
  const session = new RoundSession();
  try {
    await session.init();
    session.loadStage(stage);
    session.markReady();
    session.setParticipants(['A*100']);
    const preparation = session.prepareAuthoritativeStandby('pending');
    let disposed = 0;
    let cleared = 0;
    session.deferredCleanup.push({
      simulation: {
        dispose() {
          disposed++;
        },
        clearMarblesBatch() {
          cleared++;
          return true;
        },
      },
      disposeAfterClear: true,
    });
    session.scheduleDeferredCleanup();
    session.dispose();
    session.dispose();
    assert.equal(await preparation, null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(disposed, 1);
    assert.equal(cleared, 0);
    assert.equal(session.preparingSimulations.size, 0);
    assert.equal(session.authoritativeStandby, null);
    assert.equal(session.getCount(), 0);
    assert.equal(session.prepareStart(), null);
    assert.equal(await session.prepareAuthoritativeStandby('later'), null);
  } finally {
    session.dispose();
    globalThis.fetch = fetch;
    console.log = log;
  }
});
