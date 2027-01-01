const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { RaceSimulation } = loadTypeScriptModule('src/raceSimulation.ts');
const { RoundSession } = loadTypeScriptModule('src/roundSession.ts');
const { Box2dPhysics } = loadTypeScriptModule('src/physics-box2d.ts');
const { createSeededRandom } = loadTypeScriptModule('src/utils/random.ts');

function waitForTask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createCleanupPhysics() {
  const positions = new Map();
  let cleanupIds = null;
  let cleanupIndex = 0;
  let cleanupBatchCalls = 0;
  let maxCleanupBatch = 0;
  let destroyedBodies = 0;
  let bulkClearCalls = 0;
  let stepCalls = 0;
  let disposeCalls = 0;
  let movedOneMarble = false;

  return {
    init: async () => {},
    loadStage() {},
    clearEntities() {},
    resetWorld() {},
    clearMarbles() {
      bulkClearCalls++;
      destroyedBodies += positions.size;
      positions.clear();
      cleanupIds = null;
      cleanupIndex = 0;
    },
    clearMarblesBatch(limit) {
      cleanupBatchCalls++;
      const batchSize = Math.max(1, Math.floor(limit));
      maxCleanupBatch = Math.max(maxCleanupBatch, batchSize);
      if (!cleanupIds) {
        cleanupIds = [...positions.keys()];
        cleanupIndex = 0;
      }
      let removed = 0;
      while (cleanupIndex < cleanupIds.length && removed < batchSize) {
        const id = cleanupIds[cleanupIndex++];
        if (!positions.has(id)) continue;
        positions.delete(id);
        destroyedBodies++;
        removed++;
      }
      if (cleanupIndex >= cleanupIds.length) {
        cleanupIds = null;
        cleanupIndex = 0;
        return true;
      }
      return false;
    },
    createMarble(id, x, y) {
      positions.set(id, { x, y, angle: 0 });
    },
    getMarblePosition(id) {
      return positions.get(id);
    },
    shakeMarble() {},
    removeMarble(id) {
      if (positions.delete(id)) destroyedBodies++;
    },
    impact() {},
    start() {},
    step() {
      stepCalls++;
      if (movedOneMarble) return;
      const first = positions.values().next().value;
      if (first) first.y = 100;
      movedOneMarble = true;
    },
    getEntityRenderStates() {
      return [];
    },
    dispose() {
      disposeCalls++;
      positions.clear();
      cleanupIds = null;
      cleanupIndex = 0;
    },
    positions,
    counters() {
      return {
        cleanupBatchCalls,
        maxCleanupBatch,
        destroyedBodies,
        bulkClearCalls,
        stepCalls,
        disposeCalls,
        marbleCount: positions.size,
      };
    },
  };
}

function runSimulation(simulation, targetRank) {
  const finished = [];
  simulation.start();
  for (let frame = 0; finished.length <= targetRank; frame++) {
    if (frame > 1000) throw new Error('chunked stage equivalence race did not settle');
    simulation.advance(80, 1, 1, {
      onImpact() {},
      onFinish(marble) {
        finished.push(marble.id);
      },
      afterStep() {
        return 1;
      },
      onStepComplete() {},
    });
  }
  return finished.slice(0, targetRank + 1);
}

function chunkedEquivalenceStage() {
  return {
    title: 'chunked stage equivalence',
    finish: { y: 12 },
    camera: { zoomTriggerY: 10 },
    spawn: {
      origin: { x: 10.25, y: 1 },
      maxColumns: 10,
      columnSpacing: 0.6,
      rowSpacing: 1,
      maxUnshiftedRows: 5,
    },
    entities: [
      {
        type: 'static',
        position: { x: 100, y: 0 },
        shape: {
          type: 'polyline',
          points: [
            [0, 0],
            [1, 0],
            [2, 0],
            [3, 0],
            [4, 0],
          ],
        },
        props: { restitution: 0 },
      },
      {
        type: 'kinematic',
        position: { x: 100, y: 0 },
        shape: { type: 'box', halfWidth: 0.5, halfHeight: 0.1, rotation: 0 },
        props: { angularVelocity: 2, restitution: 0 },
      },
      {
        type: 'static',
        position: { x: 100, y: 0 },
        shape: { type: 'circle', radius: 0.2 },
        props: { restitution: 0, destroyOnContact: true },
      },
    ],
  };
}

async function withNodeBox2d(callback) {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  globalThis.fetch = undefined;
  console.log = () => {};
  try {
    return await callback();
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
}

test('deferred finish cleanup destroys marble bodies in bounded batches', async () => {
  const physics = createCleanupPhysics();
  const session = new RoundSession(new RaceSimulation(physics, 'chunked-cleanup-seed'));
  const stage = {
    title: 'cleanup stage',
    finish: { y: 20 },
    camera: { zoomTriggerY: 10 },
    spawn: {
      origin: { x: 10.25, y: 1 },
      maxColumns: 10,
      columnSpacing: 0.6,
      rowSpacing: 1,
      maxUnshiftedRows: 5,
    },
    entities: [],
  };
  await session.init();
  session.loadStage(stage);
  session.markReady();
  session.setParticipants(['A*1000']);
  const generation = session.prepareStart();
  assert.notEqual(generation, null);
  assert.equal(session.activate(generation), true);

  session.advance(80, 1, 1, {
    onImpact() {},
    onFinish() {},
    afterStep() {
      return 1;
    },
    onStepComplete() {},
  });
  const finish = session.checkFinish();
  assert.ok(finish);
  const beforeCleanup = physics.counters();
  assert.equal(beforeCleanup.cleanupBatchCalls, 0);
  assert.equal(beforeCleanup.maxCleanupBatch, 0);
  assert.equal(session.getResult().length, 1);
  let preparations = 0;
  physics.prepareStep = () => preparations++;
  session.prepareNextStep(generation);
  assert.equal(preparations, 1);
  session.setParticipants(['A*1000']);
  session.prepareNextStep(generation);
  assert.equal(preparations, 1);

  await waitForTask();
  const firstBatch = physics.counters();
  assert.equal(firstBatch.cleanupBatchCalls, 1);
  assert.equal(firstBatch.maxCleanupBatch, 64);
  assert.ok(firstBatch.marbleCount > 0);
  assert.equal(firstBatch.destroyedBodies, 65);
  assert.doesNotThrow(() => session.resetInterpolationSnapshots());

  for (let attempt = 0; physics.counters().marbleCount > 0 && attempt < 40; attempt++) {
    await waitForTask();
  }
  const complete = physics.counters();
  assert.equal(complete.marbleCount, 0);
  assert.equal(complete.destroyedBodies, 1000);
  assert.equal(complete.cleanupBatchCalls, 16);
  // The stage load already replaced the world. No bulk DestroyBody pass is needed.
  assert.equal(complete.bulkClearCalls, 0);

  const stepsAfterFinish = complete.stepCalls;
  session.advance(80, 1, 1, {
    onImpact() {},
    onFinish() {},
    afterStep() {
      return 1;
    },
    onStepComplete() {},
  });
  assert.ok(physics.counters().stepCalls > stepsAfterFinish);
});

test('cancelled deferred cleanup cannot touch a newly prepared current simulation', async () => {
  const physics = createCleanupPhysics();
  const session = new RoundSession(new RaceSimulation(physics, 'cleanup-ownership-seed'));
  const stage = {
    title: 'cleanup ownership stage',
    finish: { y: 20 },
    camera: { zoomTriggerY: 10 },
    spawn: {
      origin: { x: 10.25, y: 1 },
      maxColumns: 10,
      columnSpacing: 0.6,
      rowSpacing: 1,
      maxUnshiftedRows: 5,
    },
    entities: [],
  };
  await session.init();
  session.loadStage(stage);
  session.markReady();
  session.setParticipants(['A*1000']);
  const generation = session.prepareStart();
  assert.equal(session.activate(generation), true);
  session.advance(80, 1, 1, {
    onImpact() {},
    onFinish() {},
    afterStep() {
      return 1;
    },
    onStepComplete() {},
  });
  assert.ok(session.checkFinish());

  const beforeStart = physics.counters();
  assert.equal(beforeStart.cleanupBatchCalls, 0);
  const nextGeneration = session.prepareStart();
  assert.notEqual(nextGeneration, null);
  assert.equal(session.roundState, 'running');
  const afterStart = physics.counters();
  assert.equal(afterStart.marbleCount, 1000);
  assert.equal(afterStart.cleanupBatchCalls, 0);
  await waitForTask();
  assert.equal(physics.counters().cleanupBatchCalls, 0);
  assert.equal(physics.counters().marbleCount, 1000);
});

test('chunked stage preparation is cancellable between fixture batches', async () => {
  let batchCalls = 0;
  let disposeCalls = 0;
  const physics = {
    init: async () => {},
    clearEntities() {},
    clearMarbles() {},
    resetWorld() {},
    loadStage() {},
    beginStageLoad() {},
    loadStageEntityBatch() {
      batchCalls++;
      return false;
    },
    createMarble() {},
    shakeMarble() {},
    removeMarble() {},
    getMarblePosition() {
      return { x: 0, y: 0, angle: 0 };
    },
    getEntityRenderStates() {
      return [];
    },
    impact() {},
    start() {},
    step() {},
    dispose() {
      disposeCalls++;
    },
  };
  const simulation = new RaceSimulation(physics, 'cancel-stage-seed');
  const stage = chunkedEquivalenceStage();
  const complete = await simulation.loadStageChunked(stage, 1, () => batchCalls < 1);
  assert.equal(complete, false);
  assert.equal(batchCalls, 1);
  simulation.dispose();
  assert.equal(disposeCalls, 1);
});

test('Box2D marble batch cleanup destroys each owned body once', async () => {
  await withNodeBox2d(async () => {
    const physics = new Box2dPhysics(createSeededRandom('batch-cleanup-box2d'));
    const stage = chunkedEquivalenceStage();
    try {
      await physics.init();
      physics.loadStage(stage);
      for (let id = 0; id < 130; id++) physics.createMarble(id, 10 + id * 0.01, 1);

      assert.equal(physics.clearMarblesBatch(64), false);
      assert.equal(physics.getMarblePosition(0), undefined);
      assert.notEqual(physics.getMarblePosition(64), undefined);
      assert.equal(physics.clearMarblesBatch(64), false);
      assert.equal(physics.clearMarblesBatch(64), true);
      for (let id = 0; id < 130; id++) assert.equal(physics.getMarblePosition(id), undefined);
    } finally {
      physics.dispose();
    }
  });
});

test('chunked Box2D stage preparation matches one-shot stage and race results', async () => {
  await withNodeBox2d(async () => {
    const stage = chunkedEquivalenceStage();
    const participants = [
      { name: 'A', weight: 0.25, count: 2 },
      { name: 'B', weight: 1, count: 2 },
    ];
    const seed = 'chunked-stage-equivalence-seed';
    const spawnPositions = [
      { x: 10.25, y: 1 },
      { x: 10.85, y: 1 },
      { x: 11.45, y: 1 },
      { x: 12.05, y: 1 },
    ];
    const oneShot = new RaceSimulation(undefined, seed);
    const chunked = new RaceSimulation(undefined, seed);
    try {
      await oneShot.init();
      await chunked.init();
      oneShot.loadStage(stage);
      assert.equal(await chunked.loadStageChunked(stage, 1), true);
      assert.deepEqual(chunked.getEntityRenderStates(0), oneShot.getEntityRenderStates(0));

      oneShot.replaceMarbles(participants, 4, spawnPositions, seed);
      chunked.replaceMarbles(participants, 4, spawnPositions, seed);
      assert.deepEqual(chunked.getRenderStates(0), oneShot.getRenderStates(0));
      assert.deepEqual(runSimulation(chunked, 3), runSimulation(oneShot, 3));
    } finally {
      oneShot.dispose();
      chunked.dispose();
    }
  });
});

test('exact fixed-step catch-up matches normal Box2D stepping at the same physics tick', async () => {
  await withNodeBox2d(async () => {
    const stage = chunkedEquivalenceStage();
    const participants = [
      { name: 'A', weight: 0.5, count: 2 },
      { name: 'B', weight: 1, count: 2 },
    ];
    const positions = [
      { x: 10.25, y: 1 },
      { x: 10.85, y: 1 },
      { x: 11.45, y: 1 },
      { x: 12.05, y: 1 },
    ];
    const seed = 'physics-tick-catch-up-equivalence';
    const normal = new RaceSimulation(undefined, seed);
    const caughtUp = new RaceSimulation(undefined, seed);
    const targetTick = 240;
    const createCallbacks = (finished, captureRenderState) => {
      let step = 0;
      return {
        onImpact() {},
        onFinish(marble) {
          finished.push(marble.id);
        },
        afterStep() {
          step++;
          return step % 11 === 0 ? 0.65 : 1;
        },
        onStepComplete() {},
        captureRenderState,
      };
    };

    try {
      await normal.init();
      await caughtUp.init();
      for (const simulation of [normal, caughtUp]) {
        simulation.loadStage(stage);
        simulation.setSkillsEnabled(true);
        simulation.replaceMarbles(participants, 4, positions, seed);
        simulation.start();
      }

      const normalFinished = [];
      const normalCallbacks = createCallbacks(normalFinished, true);
      let attempts = 0;
      while (normal.getPhysicsTick() < targetTick && attempts++ < 5000) {
        normal.advance(1, 1, 1, normalCallbacks);
      }
      assert.equal(normal.getPhysicsTick(), targetTick);

      const caughtUpFinished = [];
      const caughtUpCallbacks = createCallbacks(caughtUpFinished, false);
      assert.equal(caughtUp.advanceExactSteps(targetTick, caughtUpCallbacks), targetTick);
      caughtUp.resetInterpolationSnapshots();

      assert.equal(caughtUp.getPhysicsTick(), normal.getPhysicsTick());
      assert.deepEqual(caughtUpFinished, normalFinished);
      assert.deepEqual(
        caughtUp
          .getRenderStates(1)
          .marbles.map(({ id, name, position, coolTime }) => ({ id, name, position, coolTime })),
        normal.getRenderStates(1).marbles.map(({ id, name, position, coolTime }) => ({ id, name, position, coolTime }))
      );
      assert.deepEqual(caughtUp.getRenderStates(1).entities, normal.getRenderStates(1).entities);
    } finally {
      normal.dispose();
      caughtUp.dispose();
    }
  });
});

test('empty and malformed previews cannot restart the previous completed race', async () => {
  for (const invalid of [[], ['A', 'B*0'], ['A*1001']]) {
    const physics = createCleanupPhysics();
    const session = new RoundSession(new RaceSimulation(physics, 'invalid-preview'));
    await session.init();
    session.loadStage(chunkedEquivalenceStage());
    session.markReady();
    session.setParticipants(['A*100']);
    assert.equal(session.setWinnerRange(Number.NaN, 1), false);
    assert.equal(session.setWinnerRange(0, 1.2), false);
    assert.deepEqual(session.getWinnerRange(), { start: 0, end: 0 });
    assert.ok(session.activate(session.prepareStart()));
    session.advance(80, 1, 1, {
      onImpact() {},
      onFinish() {},
      afterStep() {
        return 1;
      },
      onStepComplete() {},
    });
    assert.ok(session.checkFinish());
    assert.equal(session.setParticipants(invalid), null);
    assert.equal(session.roundState, 'ready');
    assert.equal(session.getCount(), 0);
    assert.equal(session.getResult(), null);
    assert.equal(session.prepareStart(), null);
    assert.equal(physics.counters().cleanupBatchCalls, 0);
  }
});

test('cancelled stage preparation and repeated impacts release Box2D native object wrappers', async () => {
  await withNodeBox2d(async () => {
    const physics = new Box2dPhysics(createSeededRandom('cache-bounds'));
    await physics.init();
    const box = physics.Box2D;
    physics.dispose();
    const counts = () =>
      Object.fromEntries(
        [
          'b2World',
          'b2Body',
          'b2BodyDef',
          'b2Fixture',
          'b2FixtureDef',
          'b2EdgeShape',
          'b2CircleShape',
          'b2PolygonShape',
          'b2Vec2',
          'b2Contact',
          'b2ContactEdge',
        ].map((type) => [type, Object.keys(box.getCache(box[type])).filter((ptr) => ptr !== '0').length])
      );
    const baseline = counts();
    const stage = chunkedEquivalenceStage();
    for (let round = 0; round < 4; round++) {
      physics.beginStageLoad(stage);
      assert.equal(physics.loadStageEntityBatch(1), false);
      physics.dispose();
      assert.deepEqual(counts(), baseline);
      physics.loadStage(stage);
      for (let id = 0; id < 20; id++) physics.createMarble(id, 2 + id * 0.48, 2);
      physics.start();
      for (let tick = 0; tick < 50; tick++) {
        physics.impact(tick % 20);
        physics.step(0.01);
      }
      physics.clearMarblesBatch(3);
      physics.dispose();
      physics.dispose();
      assert.deepEqual(counts(), baseline);
    }
  });
});

test('breakable obstacles consider all contacts, regardless of broad-phase contact order', async () => {
  await withNodeBox2d(async () => {
    const hit = [5, 4.8];
    const nearMiss = [6.3, 3.7];
    const stage = {
      entities: [
        {
          type: 'kinematic',
          position: { x: 5, y: 5 },
          shape: { type: 'box', halfWidth: 2.2, halfHeight: 0.1, rotation: Math.PI / 4 },
          props: { angularVelocity: 1, restitution: 1.3, destroyOnContact: true },
        },
      ],
    };
    const physics = new Box2dPhysics(createSeededRandom(88));
    await physics.init();
    try {
      for (const points of [[nearMiss], [hit, nearMiss], [nearMiss, hit]]) {
        physics.loadStage(stage);
        points.forEach(([x, y], id) => physics.createMarble(id, x, y));
        physics.start();
        physics.step(0.01);
        const remaining = points.includes(hit) ? 0 : 1;
        assert.equal(physics.getEntityRenderStates().length, remaining);
        physics.step(0.01);
        assert.equal(physics.world.GetBodyCount(), points.length + remaining);
        physics.clearMarbles();
      }
    } finally {
      physics.dispose();
    }
  });
});

test('idle solver work cannot change the presented frame or publish a contact before its tick', async () => {
  await withNodeBox2d(async () => {
    const stage = {
      finish: { y: 20 },
      entities: [
        {
          type: 'kinematic',
          position: { x: 5, y: 5 },
          shape: { type: 'box', halfWidth: 2.2, halfHeight: 0.1, rotation: Math.PI / 4 },
          props: { angularVelocity: 1, restitution: 1.3, destroyOnContact: true },
        },
      ],
    };
    const session = new RoundSession(new RaceSimulation(undefined, 88));
    await session.init();
    const sim = session.simulation;
    const callbacks = { onImpact() {}, onFinish() {}, afterStep: () => 1, onStepComplete() {} };
    try {
      session.loadStage(stage);
      session.markReady();
      sim.replaceMarbles([{ name: 'A', count: 1, weight: 1 }], 1, [{ x: 5, y: 4.8 }]);
      session.configuredCount = 1;
      const generation = session.prepareStart();
      session.prepareNextStep(generation);
      assert.equal(sim.physics.hasPreparedStep, false);
      assert.equal(session.activate(generation), true);
      session.prepareNextStep(generation - 1);
      assert.equal(sim.physics.hasPreparedStep, false);
      const snapshot = session.getRenderStates(1);
      session.prepareNextStep(generation);
      assert.equal(sim.physics.hasPreparedStep, true);
      session.prepareNextStep(generation);
      assert.equal(session.advance(8, 1, 1, callbacks), 0.8);
      assert.equal(session.getPhysicsTick(), 0);
      assert.deepEqual(session.getRenderStates(0.8), snapshot);
      session.resetTiming();
      session.resetInterpolationSnapshots();
      assert.deepEqual(session.getRenderStates(1), snapshot);
      session.advance(10, 1, 1, callbacks);
      assert.equal(session.getPhysicsTick(), 1);
      assert.equal(sim.physics.hasPreparedStep, false);
      assert.equal(session.getRenderStates(1).entities.length, 0);
      assert.deepEqual(session.getRenderStates(0).marbles[0].position, snapshot.marbles[0].position);
      session.prepareNextStep(generation);
      assert.equal(sim.physics.hasPreparedStep, true);
      session.reset();
      assert.equal(sim.physics.hasPreparedStep, false);
      session.prepareNextStep(generation);
      assert.equal(sim.physics.hasPreparedStep, false);
      assert.equal(session.getRenderStates(1).entities.length, 1);
    } finally {
      sim.dispose();
    }
  });
});

test('old and current rulesets reproduce the correct finish ticks and marble IDs on all bundled maps', async () => {
  await withNodeBox2d(async () => {
    const { stages } = loadTypeScriptModule('src/data/maps.ts');
    const { getMarbleSpawnLayout } = loadTypeScriptModule('src/utils/marbleSpawn.ts');
    const expected = [
      [
        [1523, 4],
        [1759, 1],
        [1997, 3],
        [2178, 6],
        [2201, 0],
        [2232, 5],
        [2544, 7],
        [3368, 2],
      ],
      [
        [2005, 6],
        [2024, 4],
        [2048, 1],
        [2147, 0],
        [2157, 7],
        [2234, 3],
        [2312, 5],
        [2416, 2],
      ],
      [
        [640, 0],
        [754, 4],
        [851, 7],
        [1364, 1],
        [2777, 3],
        [3235, 2],
        [6897, 5],
        [6937, 6],
      ],
      [
        [3642, 1],
        [3806, 7],
        [4371, 6],
        [5264, 4],
        [5339, 3],
        [5340, 2],
        [5400, 5],
        [6727, 0],
      ],
    ];
    const withFixedContacts = [
      expected[0],
      [
        [1870, 3],
        [1982, 5],
        [2060, 7],
        [2084, 1],
        [2098, 6],
        [2151, 4],
        [2225, 2],
        [2289, 0],
      ],
      expected[2],
      [
        [2333, 7],
        [2677, 1],
        [3317, 0],
        [3594, 5],
        [3602, 3],
        [4120, 2],
        [4327, 6],
        [5056, 4],
      ],
    ];
    for (const ruleset of [1, 2]) {
      for (const [index, stage] of stages.entries()) {
        const sim = new RaceSimulation(undefined, 'match-29');
        await sim.init();
        try {
          sim.loadStage(stage);
          sim.setSkillsEnabled(true);
          sim.replaceMarbles(
            [
              { name: 'A', count: 4, weight: 0.1 },
              { name: 'B', count: 4, weight: 1.1 },
            ],
            8,
            getMarbleSpawnLayout(8, stage.spawn).positions
          );
          sim.start(ruleset);
          const finished = [];
          const callbacks = {
            onImpact() {},
            onFinish(marble) {
              finished.push([sim.getPhysicsTick(), marble.id]);
            },
            afterStep() {
              return 1;
            },
            onStepComplete() {},
          };
          for (let frame = 0; frame < 1000 && sim.getCount() > 0; frame++) {
            if (frame % 2 === 0) sim.prepareNextStep();
            sim.advance(80, 1, 1, callbacks);
          }
          assert.deepEqual(finished, (ruleset === 1 ? expected : withFixedContacts)[index], stage.title);
        } finally {
          sim.dispose();
        }
      }
    }
  });
});

test('unversioned replays keep their original winners while current previews use all contacts', async () => {
  await withNodeBox2d(async () => {
    const { SimulationClient } = loadTypeScriptModule('src/simulationClient.ts');
    const client = new SimulationClient();
    const replay = {
      version: 1,
      seed: 'match-29',
      mapIndex: 1,
      participants: ['A*4', 'B/2*4'],
      skillsEnabled: true,
      winnerRange: { start: 0, end: 7 },
    };
    const original = await client.preview(replay);
    const updated = await client.preview({ ...replay, rulesetVersion: 2 });
    assert.deepEqual(original.replay, replay);
    assert.equal(updated.replay.rulesetVersion, 2);
    assert.deepEqual(
      original.winners.map((m) => m.marbleId),
      [6, 4, 1, 0, 7, 3, 5, 2]
    );
    assert.deepEqual(
      updated.winners.map((m) => m.marbleId),
      [3, 5, 7, 1, 6, 4, 2, 0]
    );
    assert.deepEqual((await client.preview({ ...replay, rulesetVersion: 1 })).winners, original.winners);
  });
});

test('obstacle snapshots preserve old angles and reuse static transforms across steps', async () => {
  await withNodeBox2d(async () => {
    const physics = new Box2dPhysics(createSeededRandom('snapshot'));
    await physics.init();
    try {
      physics.loadStage(chunkedEquivalenceStage());
      const before = physics.getEntityRenderStates();
      physics.step(0.01);
      const after = physics.getEntityRenderStates();
      assert.equal(before[0], after[0]);
      assert.ok(Object.isFrozen(before[0]));
      assert.equal(before[2], after[2]);
      assert.notEqual(before[1], after[1]);
      assert.equal(before[1].angle, 0);
      assert.ok(after[1].angle > 0);
      const angle = after[1].angle;
      physics.step(0.01);
      assert.equal(after[1].angle, angle);
      assert.ok(physics.getEntityRenderStates()[1].angle > angle);
    } finally {
      physics.dispose();
    }
  });
});

test('both nearly sorted and scrambled fields follow height then ascending id', () => {
  const simulation = new RaceSimulation(undefined, 'order');
  const random = createSeededRandom('overtakes');
  for (const length of [2, 17, 100, 1000]) {
    const marbles = Array.from({ length }, (_, id) => ({ id }));
    simulation.marbles = marbles;
    for (let frame = 0; frame < 24; frame++) {
      simulation.stepPositions = marbles.map((_, index) => ({
        y: frame === 0 ? index : frame === 1 ? 0 : Math.floor(random.next() * 32),
      }));
      const positions = simulation.stepPositions;
      const expected = marbles.slice().sort((a, b) => positions[b.id].y - positions[a.id].y || a.id - b.id);
      simulation.sortByHeight();
      assert.deepEqual(marbles, expected);
    }
  }
});

test('interpolation pairs rotating bodies by id when a preceding obstacle disappears', () => {
  const simulation = new RaceSimulation(undefined, 9);
  const entity = (id, x) => ({ id, x, y: 0, angle: 0, shape: { type: 'circle', radius: 1 } });
  simulation.previousEntities = [entity(0, 1), entity(1, 10), entity(2, 50)];
  simulation.currentEntities = [entity(1, 14), entity(2, 58), entity(3, 100)];
  const frame = simulation.getEntityRenderStates(0.25);
  assert.deepEqual(frame, [entity(1, 11), entity(2, 52), entity(3, 100)]);
  frame[0].x = 99;
  assert.equal(simulation.getEntityRenderStates(0.25)[0].x, 11);
});

test('Box2D honors an optional position buffer and leaves standalone reads untouched', async () => {
  await withNodeBox2d(async () => {
    const physics = new Box2dPhysics(createSeededRandom('positions'));
    await physics.init();
    try {
      physics.createMarble(0, 2, 4);
      physics.start();
      const snapshot = physics.getMarblePosition(0);
      const target = { x: 0, y: 0, angle: 0 };
      assert.equal(physics.getMarblePosition(0, target), target);
      assert.deepEqual(target, snapshot);
      physics.step(0.01);
      assert.equal(physics.getMarblePosition(0, target), target);
      assert.ok(target.y > snapshot.y);
      assert.deepEqual(snapshot, { x: 2, y: 4, angle: 0 });
      physics.removeMarble(0);
      assert.equal(physics.getMarblePosition(0, target), undefined);
    } finally {
      physics.dispose();
    }
  });
});

test('synchronous frame reuse matches independent snapshots and never changes a retained frame', async () => {
  await withNodeBox2d(async () => {
    const simulation = new RaceSimulation(undefined, 'live-or-copy');
    await simulation.init();
    try {
      simulation.loadStage(chunkedEquivalenceStage());
      simulation.replaceMarbles(
        [{ name: 'Team', count: 12, weight: 1 }],
        12,
        Array.from({ length: 12 }, (_, i) => ({ x: 3 + i * 0.7, y: 1 }))
      );
      simulation.start();
      const snapshot = simulation.getRenderStates(0);
      const original = structuredClone(snapshot);
      const live = simulation.getRenderStates(0, true);
      const initialById = new Map(live.marbles.map((m) => [m.id, m]));
      assert.deepEqual(live, snapshot);
      const callbacks = { onImpact() {}, onFinish() {}, afterStep: () => 1, onStepComplete() {} };
      for (let i = 1; i <= 40; i++) {
        simulation.advance(16, 1, 1, callbacks);
        const alpha = (i % 7) / 7;
        const frame = simulation.getRenderStates(alpha, true);
        assert.deepEqual(frame, simulation.getRenderStates(alpha));
        assert.equal(frame.marbles, live.marbles);
        assert.equal(frame.entities, live.entities);
        for (const m of frame.marbles) assert.equal(m, initialById.get(m.id));
      }
      assert.deepEqual(snapshot, original);
      simulation.clearMarbles();
      assert.equal(simulation.getRenderStates(0, true).marbles.length, 0);
      assert.deepEqual(snapshot, original);
    } finally {
      simulation.dispose();
    }
  });
});

test('headless ticks skip rotation reads and restore the last published angle before solver lookahead', async () => {
  await withNodeBox2d(async () => {
    const engine = new Box2dPhysics(createSeededRandom('rotate'));
    const race = new RaceSimulation(engine, 'rotate');
    await race.init();
    try {
      race.loadStage(chunkedEquivalenceStage());
      race.replaceMarbles([{ name: 'A', weight: 1, count: 1 }], 1, [{ x: 10, y: 1 }]);
      race.start();
      const body = engine.marbleMap[0].body;
      body.SetAngularVelocity(3);
      const angle = body.GetAngle.bind(body);
      let reads = 0;
      body.GetAngle = () => {
        reads++;
        return angle();
      };
      const quiet = {
        onImpact() {},
        onFinish() {},
        afterStep: () => 1,
        onStepComplete() {},
        captureRenderState: false,
      };
      race.advanceExactSteps(8, quiet);
      assert.ok(angle() > 0);
      assert.equal(reads, 0);
      race.resetInterpolationSnapshots();
      assert.equal(race.getRenderStates(1).marbles[0].position.angle, angle());
      race.advanceExactSteps(8, quiet);
      const published = angle();
      race.prepareNextStep();
      assert.notEqual(angle(), published);
      race.resetInterpolationSnapshots();
      assert.equal(race.getRenderStates(1).marbles[0].position.angle, published);
      race.advanceExactSteps(1, { ...quiet, captureRenderState: true });
      assert.equal(race.getRenderStates(1).marbles[0].position.angle, angle());
    } finally {
      race.dispose();
    }
  });
});
