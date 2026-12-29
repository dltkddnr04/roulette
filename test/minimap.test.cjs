const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { Minimap, MINIMAP_WIDTH } = loadTypeScriptModule('src/minimap.ts');
const { initialZoom } = loadTypeScriptModule('src/data/constants.ts');

function context() {
  const calls = [];
  const ctx = { calls };
  for (const method of [
    'save',
    'restore',
    'translate',
    'scale',
    'fillRect',
    'strokeRect',
    'beginPath',
    'rect',
    'clip',
    'rotate',
    'arc',
    'stroke',
    'fill',
    'moveTo',
    'lineTo',
  ]) {
    ctx[method] = (...args) => calls.push([method, ...args]);
  }
  return ctx;
}

function params(entities = [], finish = 100) {
  return {
    stage: { finish: { y: finish }, entities },
    entities: [],
    marbles: [],
    camera: { x: 12, y: 30, zoom: 2 },
    size: { x: 1200, y: 600 },
    theme: { minimapBackground: 'black', minimapViewport: 'white' },
  };
}

function box(x, halfWidth, halfHeight, rotation = 0, angularVelocity) {
  return {
    position: { x, y: 0 },
    type: angularVelocity === undefined ? 'static' : 'kinematic',
    props: { angularVelocity },
    shape: { type: 'box', halfWidth, halfHeight, rotation },
  };
}

test('fits tall maps and maps local pointer coordinates through the actual scale', () => {
  const minimap = new Minimap();
  const ctx = context();
  const positions = [];
  minimap.onViewportChange((position) => positions.push(position));
  minimap.render(ctx, params([], 1000), 800, 220);
  assert.deepEqual(minimap.getBoundingBox(), { x: 10, y: 10, w: 5.2, h: 200 });
  minimap.onMouseMove({ x: 2.6, y: 100 });
  minimap.onMouseMove();
  assert.deepEqual(positions, [{ x: 13, y: 500 }, undefined]);
});

test('fits wide maps, including negative coordinates and rotated bounds', () => {
  const minimap = new Minimap();
  const ctx = context();
  const positions = [];
  minimap.onViewportChange((position) => positions.push(position));
  const stage = params([box(-20, 3, 4, Math.PI / 2), box(50, 10, 1, 0)]);
  minimap.render(ctx, stage, 800, 900);
  const scale = MINIMAP_WIDTH / 84; // x = -24 .. 60
  assert.equal(minimap.getBoundingBox().w, MINIMAP_WIDTH);
  assert.equal(minimap.getBoundingBox().h, 100 * scale);
  minimap.onMouseMove({ x: 24 * scale, y: 50 * scale });
  assert.deepEqual(positions[0], { x: 0, y: 50 });
  assert.ok(ctx.calls.some((call) => call[0] === 'translate' && call[1] === 24));
});

test('long stationary walls use their actual width while rotating boxes use their sweep', () => {
  const minimap = new Minimap();
  const ctx = context();
  minimap.render(ctx, params([box(0, 1, 400)]), 800, 900);
  assert.deepEqual(minimap.getBoundingBox(), { x: 10, y: 10, w: 104, h: 100 * (104 / 27) });
  minimap.render(ctx, params([box(0, 1, 400, 0, 1)]), 800, 900);
  assert.ok(minimap.getBoundingBox().h < 20);
  minimap.render(ctx, params([box(0, 1, 400, 0, 0)]), 800, 900);
  assert.equal(minimap.getBoundingBox().w, 104);
  assert.ok(minimap.getBoundingBox().h > 300);
});

test('polyline bounds, viewport zoom and degenerate sizes remain consistent', () => {
  const minimap = new Minimap();
  const ctx = context();
  const stage = params([
    {
      type: 'static',
      props: {},
      position: { x: -5, y: 0 },
      shape: {
        type: 'polyline',
        points: [
          [-10, 2],
          [40, 1],
        ],
      },
    },
  ]);
  minimap.render(ctx, stage, 800, 900);
  const scale = 104 / 50; // x = -15 .. 35
  assert.equal(minimap.getBoundingBox().h, 100 * scale);
  assert.ok(ctx.calls.some((call) => call[0] === 'clip'));
  const zoom = 2 * initialZoom;
  assert.ok(
    ctx.calls.some(
      (call) =>
        call[0] === 'strokeRect' &&
        call[1] === 12 - 1200 / zoom / 2 &&
        call[2] === 30 - 600 / zoom / 2 &&
        call[3] === 1200 / zoom &&
        call[4] === 600 / zoom
    )
  );
  let moved = false;
  minimap.onViewportChange(() => {
    moved = true;
  });
  minimap.render(ctx, stage, 0, 0);
  assert.equal(minimap.getBoundingBox().w, 0);
  minimap.onMouseMove({ x: 1, y: 1 });
  assert.equal(moved, false);
  minimap.render(ctx, params([], 0), 800, 900);
  assert.equal(minimap.getBoundingBox().h, 0);
});

test('marbles are batched by hue and off-map marbles are skipped', () => {
  const minimap = new Minimap();
  const ctx = context();
  const p = params();
  p.marbles = Array.from({ length: 1000 }, (_, i) => ({
    hue: i % 2 ? 1 : 121,
    size: 0.3,
    position: { x: 5, y: 10, angle: 0 },
  }));
  p.marbles.push({ hue: 1, size: 0.3, position: { x: 500, y: 10, angle: 0 } });
  minimap.render(ctx, p, 800, 900);
  assert.equal(ctx.calls.filter(([name]) => name === 'arc').length, 1000);
  assert.equal(ctx.calls.filter(([name]) => name === 'fill').length, 2);
  assert.equal(ctx.calls.filter(([name]) => name === 'moveTo').length, 1000);
  p.marbles.length = 0;
  ctx.calls.length = 0;
  minimap.render(ctx, p, 800, 900);
  assert.equal(ctx.calls.filter(([name]) => name === 'arc').length, 0);
});
