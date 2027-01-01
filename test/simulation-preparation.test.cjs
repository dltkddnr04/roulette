const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { RaceSimulation } = loadTypeScriptModule('src/raceSimulation.ts');

function makePhysics() {
  const calls = [];
  const positions = new Map();
  return {
    calls,
    init: async () => {},
    loadStage(stage) {
      calls.push(['load', stage.name]);
    },
    beginStageLoad(stage) {
      calls.push(['begin', stage.name]);
    },
    loadStageEntityBatch() {
      calls.push(['batch']);
      return true;
    },
    clearEntities() {},
    resetWorld() {},
    clearMarbles() {
      positions.clear();
    },
    createMarble(id, x, y) {
      positions.set(id, { x, y, angle: 0 });
    },
    getMarblePosition(id) {
      return positions.get(id);
    },
    getEntityRenderStates() {
      return [];
    },
    removeMarble(id) {
      positions.delete(id);
    },
    shakeMarble() {},
    impact() {},
    start() {},
    step() {},
    dispose() {
      positions.clear();
    },
    positions,
  };
}

test('a superseded chunked stage load cannot continue into the new world', async () => {
  const physics = makePhysics();
  const simulation = new RaceSimulation(physics, 'stage-race');
  const old = simulation.loadStageChunked({ name: 'old' }, 1);
  simulation.loadStage({ name: 'new' });
  assert.equal(await old, false);
  assert.deepEqual(physics.calls, [
    ['begin', 'old'],
    ['load', 'new'],
  ]);
});

test('a superseded chunked marble rebuild cannot append to the new population', async () => {
  const physics = makePhysics();
  const simulation = new RaceSimulation(physics, 'marble-race');
  const participants = [{ name: 'A', count: 3, weight: 1 }];
  const positions = [
    { x: 1, y: 1 },
    { x: 2, y: 1 },
    { x: 3, y: 1 },
  ];
  const old = simulation.replaceMarblesChunked(participants, 3, positions, 'old', true, 1);
  simulation.replaceMarbles(participants, 3, positions, 'new');
  assert.equal(await old, false);
  assert.equal(simulation.getCount(), 3);
  assert.equal(physics.positions.size, 3);
});
