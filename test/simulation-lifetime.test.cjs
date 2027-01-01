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
