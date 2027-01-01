const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { Box2dPhysics } = loadTypeScriptModule('src/physics-box2d.ts');
const { createSeededRandom } = loadTypeScriptModule('src/utils/random.ts');

test('reusing a world releases retired marble wrappers without invalidating stage bodies', async () => {
  const fetch = globalThis.fetch;
  const log = console.log;
  globalThis.fetch = undefined;
  console.log = () => {};
  const physics = new Box2dPhysics(createSeededRandom('marble-lifetime'));
  try {
    await physics.init();
    physics.loadStage({
      entities: [
        {
          type: 'static',
          position: { x: 0, y: 15 },
          shape: { type: 'box', halfWidth: 10, halfHeight: 1, rotation: 0 },
          props: { restitution: 0 },
        },
      ],
    });
    const box = physics.Box2D;
    const count = (type) => Object.keys(box.getCache(box[type])).filter((p) => p !== '0').length;
    const stageCounts = ['b2Body', 'b2Fixture', 'b2Vec2'].map(count);
    for (let round = 0; round < 3; round++) {
      for (let id = 0; id < 100; id++) physics.createMarble(id, id * 0.1, 1);
      // Native fixtures must stay in the world, but no separate JS handle
      // is needed for a marble fixture, even while its body is still live.
      assert.equal(count('b2Fixture'), stageCounts[1]);
      assert.equal(physics.world.GetBodyCount(), 101);
      physics.start();
      while (!physics.clearMarblesBatch(13)) {}
      assert.deepEqual(['b2Body', 'b2Fixture', 'b2Vec2'].map(count), stageCounts);
      assert.equal(physics.world.GetBodyCount(), 1);
      assert.equal(physics.getEntityRenderStates().length, 1);
    }
  } finally {
    physics.dispose();
    globalThis.fetch = fetch;
    console.log = log;
  }
});

test('each live Box2D world owns one marble definition and one circle, even across clears', async (t) => {
  const fetch = globalThis.fetch;
  globalThis.fetch = undefined;
  const random = createSeededRandom('templates');
  const ref = createSeededRandom('templates');
  const first = new Box2dPhysics(random);
  const second = new Box2dPhysics(random);
  t.after(() => {
    first.dispose();
    second.dispose();
    globalThis.fetch = fetch;
  });
  await Promise.all([first.init(), second.init()]);
  const box = first.Box2D;
  const counts = () =>
    ['b2CircleShape', 'b2BodyDef'].map((type) => Object.keys(box.getCache(box[type])).filter((p) => p !== '0').length);
  const before = counts();
  for (const world of [first, second]) {
    for (let id = 0; id < 50; id++) {
      world.createMarble(id, id, 1);
      ref.next();
    }
    for (let id = 0; id < 50; id++) assert.deepEqual(world.getMarblePosition(id), { x: id, y: 1, angle: 0 });
    assert.equal(random.next(), ref.next());
    world.clearMarbles();
    world.createMarble(0, 0, 7);
    ref.next();
  }
  assert.deepEqual(
    counts(),
    before.map((v) => v + 2)
  );
  first.resetWorld();
  assert.deepEqual(
    counts(),
    before.map((v) => v + 1)
  );
  second.start();
  second.step(0.01);
  assert.ok(second.getMarblePosition(0).y > 7);
  second.dispose();
  assert.deepEqual(counts(), before);
});

test('batch cleanup visits only live bodies in ascending ID order and leaves no detached bodies after refilling', async (t) => {
  const fetch = globalThis.fetch;
  globalThis.fetch = undefined;
  const physics = new Box2dPhysics(createSeededRandom('partial-clear'));
  t.after(() => {
    physics.dispose();
    globalThis.fetch = fetch;
  });
  await physics.init();
  for (const id of [7, 4, 3, 0, 8]) physics.createMarble(id, id, 1);
  physics.removeMarble(3);
  physics.removeMarble(8);
  assert.equal(physics.clearMarblesBatch(1), false);
  assert.equal(physics.getMarblePosition(0), undefined);
  assert.equal(physics.getMarblePosition(4).x, 4);
  assert.equal(physics.clearMarblesBatch(1), false);
  assert.equal(physics.getMarblePosition(7).x, 7);
  assert.equal(physics.clearMarblesBatch(1), true);
  assert.equal(physics.world.GetBodyCount(), 0);

  for (const id of [1, 0]) physics.createMarble(id, id, 1);
  assert.equal(physics.clearMarblesBatch(1), false);
  physics.createMarble(0, 0, 2);
  physics.clearMarbles();
  assert.equal(physics.world.GetBodyCount(), 0);
});
