const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');

const { Camera, focusIntensity } = load('src/camera.ts');
const { stages } = load('src/data/maps.ts');
const { ProgressMap } = load('src/progressMap.ts');
const { RaceStandings } = load('src/raceStandings.ts');

const pot = stages[2];
const flat = { finish: { y: 100 }, camera: { zoomTriggerY: 94 } };
const marble = (id, x, y) => ({ id, position: { x, y, angle: 0 } });

test('all bundled stages have a cached path from high spawns to the finish', () => {
  for (const stage of stages) {
    const map = ProgressMap.for(stage);
    assert.equal(map, ProgressMap.for(stage));
    const start = map.distanceAt(13, 1);
    assert.ok(start > 0 && start < 1000, stage.title);
    assert.ok(map.distanceAt(13, -80) > start);
    assert.ok(map.distanceAt(13, stage.finish.y - 0.5) < 1);
    assert.equal(map.distanceAt(13, stage.finish.y + 2), 0);
  }
});

test('the short route through the pot ranks ahead of a lower marble that has to climb back up', () => {
  const standings = new RaceStandings();
  const active = Object.freeze([marble(0, 9, 82), marble(1, 13, 75), marble(2, 13, 60)]);
  standings.update(
    pot,
    1,
    10,
    active,
    active.map((m) => m.position)
  );
  assert.equal(standings.idAt(0), 1);
  assert.equal(standings.idAt(2), 0);
  const displayed = standings.forDisplay(1, active);
  assert.deepEqual(
    displayed.map((m) => m.id),
    [1, 2, 0]
  );
  assert.deepEqual(
    active.map((m) => m.id),
    [0, 1, 2]
  );
  assert.equal(standings.forDisplay(2, active), active);
  const remaining = [active[0], active[2]];
  standings.update(
    pot,
    1,
    20,
    remaining,
    active.map((m) => m.position)
  );
  assert.deepEqual(
    standings.forDisplay(1, remaining).map((m) => m.id),
    [2, 0]
  );
  standings.update(
    pot,
    1,
    30,
    [active[0]],
    active.map((m) => m.position)
  );
  assert.equal(standings.idAt(0), 0);
  assert.equal(standings.idAt(1), undefined);
});

test('only fixed obstacles block a route and moving or breakable obstacles leave a path', () => {
  const wall = {
    type: 'static',
    position: { x: 13, y: 12 },
    props: { restitution: 0 },
    shape: { type: 'box', halfWidth: 6, halfHeight: 0.2, rotation: 0 },
  };
  const distance = (entity) => ProgressMap.for({ ...flat, entities: [entity] }).distanceAt(13, 10);
  const direct = ProgressMap.for(flat).distanceAt(13, 10);
  assert.ok(distance(wall) > direct + 3);
  assert.equal(distance({ ...wall, props: { restitution: 0, destroyOnContact: true } }), direct);
  assert.equal(distance({ ...wall, type: 'kinematic', props: { restitution: 0, angularVelocity: 2 } }), direct);
});

test('live ranks absorb small lead changes and clear their history at a new start', () => {
  const standings = new RaceStandings();
  const active = [{ id: 1 }, { id: 0 }];
  const sample = (time, lead, generation = 1) => {
    standings.update(flat, generation, time, active, [
      { x: 13, y: 50 },
      { x: 13, y: 50 + lead },
    ]);
    return standings.idAt(0);
  };
  assert.equal(sample(10, 0), 0);
  assert.equal(sample(30, 15), 0);
  assert.equal(sample(1010, 0.1), 0);
  assert.equal(sample(1060, 4), 1);
  assert.equal(sample(10, -1, 2), 0);
});

test('pot focus follows the narrow exit, other stages keep their finish line trigger', () => {
  assert.equal(focusIntensity(pot, { x: 13, y: 77 }), 1);
  assert.equal(focusIntensity(pot, { x: 15, y: 77 }), 0.5);
  assert.equal(focusIntensity(pot, { x: 13, y: 82 }), 0);
  assert.equal(focusIntensity(pot, { x: 13, y: 92.5 }), 0);
  assert.equal(focusIntensity(flat, { x: 0, y: 94 }), 1);
  assert.equal(focusIntensity(flat, { x: 0, y: 99 }), 0);
});

function follow() {
  const camera = new Camera();
  camera.initializePosition({ x: 0, y: 0 });
  camera.startFollowingMarbles();
  return camera;
}

function advance(camera, marbles, ms, hz = 60, stage = flat, targetIndex = 0) {
  for (let i = 0; i < Math.round((ms * hz) / 1000); i++) {
    camera.update({
      marbleRenderStates: marbles.map((m) => ({ ...m, position: { ...m.position } })),
      stage,
      targetIndex,
      viewSize: { x: 32, y: 18 },
      deltaTime: 1000 / hz,
    });
  }
}

test('the camera frames both contenders and releases a distant rival at different refresh rates', () => {
  const cameras = [follow(), follow()];
  const field = [marble(0, 31, 52), marble(1, 5, 45), marble(2, 25, 30)];
  for (const [index, hz] of [60, 120].entries()) {
    const camera = cameras[index];
    advance(camera, field, 500, hz, flat, 1);
    assert.ok(camera.zoom < 0.85 && camera.zoom >= 0.6);
  }
  assert.ok(Math.abs(cameras[0].x - cameras[1].x) < 1e-8);
  assert.ok(Math.abs(cameras[0].y - cameras[1].y) < 1e-8);
  advance(cameras[0], field, 2000, 60, flat, 1);
  assert.deepEqual(cameras[0].position, { x: 15, y: 37.5 });
  advance(cameras[0], [field[1], marble(2, 25, -50)], 2000);
  assert.deepEqual(cameras[0].position, { x: 5, y: 45 });
  assert.equal(cameras[0].zoom, 1);
});

test('short ranking reversals keep tracking fresh positions by id and finishers are replaced immediately', () => {
  const camera = follow();
  const a = marble(0, 5, 30);
  const b = marble(1, 7, 29);
  const c = marble(2, 25, 28);
  advance(camera, [a, b, c], 2000);
  assert.equal(camera.x, 6);
  advance(camera, [c, marble(0, 7, 30), marble(1, 9, 29)], 200);
  assert.ok(camera.x > 6 && camera.x < 8);
  advance(camera, [a, b, c], 1000);
  assert.equal(camera.x, 6);
  advance(camera, [c, b], 250);
  assert.ok(camera.x > 6 && camera.x < 16);
  advance(camera, [c, b], 2000);
  assert.equal(camera.x, 16);
});

test('pot overview, rival zoom, minimap lock and new round reset do not fight each other', () => {
  const camera = follow();
  const target = marble(0, 7, 66);
  advance(camera, [target, marble(1, 6, 67)], 2500, 60, pot);
  assert.deepEqual(camera.position, { x: 13, y: 74 });
  assert.equal(camera.zoom, 18 / 28);
  advance(camera, [target, marble(1, 13, 77)], 2000, 60, pot);
  assert.equal(camera.zoom, 4);
  assert.ok(Math.abs(camera.y - 77) < 18 / 8);
  camera.lock(true);
  camera.setTargetPosition({ x: 8, y: 20 });
  advance(camera, [target], 2000, 60, pot);
  assert.deepEqual(camera.position, { x: 8, y: 20 });
  camera.initializePosition({ x: 13, y: 1 }, 0.8);
  advance(camera, [target], 1000, 60, pot);
  assert.equal(camera.zoom, 0.8);
  camera.startFollowingMarbles();
  advance(camera, [marble(0, 9, 24)], 2000);
  assert.deepEqual(camera.position, { x: 9, y: 24 });
  assert.equal(camera.zoom, 1);
});

test('borrowed confetti matches snapshots while separate bursts and impact rings expire in order', () => {
  const { PresentationEffects } = load('src/presentationEffects.ts');
  const effects = new PresentationEffects();
  const check = (count, rings) => {
    const snapshot = effects.getRenderState();
    const live = effects.getRenderState(true);
    assert.equal(live.particles.length, count);
    assert.equal(live.skillEffects.length, rings);
    assert.deepEqual(live.skillEffects, snapshot.skillEffects);
    assert.deepEqual(
      live.particles.map(({ x, y, color, alpha }) => ({ x, y, color, alpha })),
      snapshot.particles
    );
    return snapshot;
  };
  effects.shot(35, 60);
  effects.addImpact({ x: 3, y: 4 });
  const first = check(200, 1);
  effects.update(250);
  effects.shot(15, 20);
  effects.addImpact({ x: 5, y: 6 });
  effects.update(250);
  const halfway = check(400, 2);
  assert.equal(halfway.particles[0].alpha, 1 - (500 / 3000) ** 2);
  assert.equal(halfway.particles[200].alpha, 1 - (250 / 3000) ** 2);
  effects.update(10);
  check(400, 1);
  effects.update(2490);
  assert.equal(check(400, 0).particles[0].alpha, 0);
  effects.update(10);
  assert.equal(check(200, 0).particles[0].color, halfway.particles[200].color);
  effects.update(250);
  check(0, 0);
  assert.equal(first.particles.length, 200);
  assert.ok(first.particles.every((p) => p.alpha === 1 && p.x === 35 && p.y === 60));
  effects.shot(20, 10);
  effects.clear();
  check(0, 0);
});
