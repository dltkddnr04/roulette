// Grid fingerprints captured from d614887. Float32 values are encoded little-endian.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { ProgressMap } = loadTypeScriptModule('src/progressMap.ts');
const { stages } = loadTypeScriptModule('src/data/maps.ts');

const fixtures = [
  { finish: { y: 3 }, entities: [] },
  {
    finish: { y: 12 },
    entities: [
      {
        type: 'static',
        position: { x: 0, y: 4 },
        shape: { type: 'box', halfWidth: 3, halfHeight: 0.2, rotation: 0.3 },
        props: { restitution: 0 },
      },
      {
        type: 'static',
        position: { x: 4, y: 8 },
        shape: { type: 'circle', radius: 1.5 },
        props: { restitution: 1.5 },
      },
      {
        type: 'kinematic',
        position: { x: 2, y: 5 },
        shape: {
          type: 'polyline',
          points: [
            [-2, 0],
            [0, -3],
            [3, 1],
          ],
        },
        props: { restitution: 0, angularVelocity: 2 },
      },
      {
        type: 'static',
        position: { x: 1, y: 9 },
        shape: {
          type: 'polyline',
          points: [
            [-2, 0],
            [0, 1],
            [2, 0],
          ],
        },
        props: { restitution: 0, destroyOnContact: true },
      },
    ],
  },
  {
    finish: { y: -20 },
    entities: [
      {
        type: 'static',
        position: { x: 0, y: -29 },
        shape: { type: 'box', halfWidth: 0.1, halfHeight: 3, rotation: 0 },
        props: { restitution: 0 },
      },
    ],
  },
];

const expected = [
  [101, 573, 0, -31, 'd4d24826ebe8662a4eab05e8a354ac0971c8aba7ddecd64a02e727b149ca82cd'],
  [76, 461, 3, -31, '551d7ecc77508369fae143925df6ee4172e6c0055a68f5954b8741b3b25827e4'],
  [97, 493, 1, -31, '2e51e743934855b37640f2ed4865b3f917622fe6b99516c6e889476cf71dfc4c'],
  [93, 1121, 0, -31, 'a3d1ab8539149b12809b0d665af4f49630a8420d97148f1aedeff00f16ddc284'],
  [113, 21, -1, -1, '3b29d6975424e7f7865948b0c5398d09c06225dc5657041e4e122f2120aa3f2f'],
  [43, 49, -4, 1, '8c2e621cb7f0a699289803d60afe1c50405c6910eeb1f4312c924d8b7d347e32'],
  [14, 49, -2, -31, '3cdaa40fde9122e49479c90eedf1c07be4065e899ae1e1a71b6d7f765e21082c'],
];

test('progress grids match baseline float32 values and dimensions', () => {
  for (const [index, stage] of [...stages, ...fixtures].entries()) {
    const { cols, rows, minX, minY, dist } = ProgressMap.for(stage).toGrid();
    const bytes = Buffer.allocUnsafe(dist.length * 4);
    for (let i = 0; i < dist.length; i++) bytes.writeFloatLE(dist[i], i * 4);
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual([cols, rows, minX, minY, hash], expected[index], stage.title ?? `fixture ${index}`);
  }
});
