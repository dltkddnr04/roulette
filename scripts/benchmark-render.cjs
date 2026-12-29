const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { chromium, webkit } = require('@playwright/test');

const { values } = parseArgs({
  options: {
    'dist-dir': { type: 'string', default: 'dist' },
    baseline: { type: 'string' },
    profile: { type: 'string', default: 'desktop' },
  },
});
const profiles = {
  desktop: { browser: chromium, viewport: { width: 1365, height: 850 }, deviceScaleFactor: 1 },
  retina: { browser: chromium, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
  mobile: {
    browser: webkit,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
};

// Runs in an isolated browser context. Use the normal update loop with a
// controlled frame clock, including camera, physics, rank list and minimap.
async function measureInPage(compare) {
  const game = window.roulette;
  const session = game._roundSession;
  const renderer = game._renderer;
  const canvas = renderer.canvas;
  const ctx = canvas.getContext('2d');
  const camera = game._camera;
  game._scheduleUpdateFrame = () => {};
  await new Promise((resolve) => requestAnimationFrame(resolve));
  let time = 1000;
  let random = 48;
  Math.random = () => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return random / 4294967296;
  };
  const tick = () => {
    time += 16;
    const now = Date.now;
    Date.now = () => time;
    try {
      game._update();
    } finally {
      Date.now = now;
    }
  };
  function medianFrame(draw) {
    const samples = [];
    for (let batch = 0; batch <= 9; batch++) {
      const start = performance.now();
      for (let i = 0; i < 10; i++) draw();
      // Flush queued canvas commands once per batch, outside the frame loop.
      ctx.getImageData(0, 0, 1, 1);
      if (batch) samples.push((performance.now() - start) / 10);
    }
    return Number(samples.sort((a, b) => a - b)[4].toFixed(3));
  }
  const frames = {};
  async function record(label) {
    if (!compare) return;
    const { width, height } = canvas;
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const hash = await crypto.subtle.digest('SHA-256', pixels.buffer);
    frames[label] = [width, height, session.getPhysicsTick(), camera.x, camera.y, camera.zoom, ...new Uint8Array(hash)];
  }
  const rows = [];
  for (const [map, count] of [
    [0, 6],
    [0, 100],
    [0, 500],
    [0, 1000],
    [1, 500],
    [2, 6],
    [3, 100],
  ]) {
    game.reset();
    game.setMap(map);
    game.setTheme('dark');
    game.setRenderScale(0.5);
    game.setSkillsEnabled(true);
    game.setSeed(724461);
    game.setMarbles(
      count === 6 ? ['수박*2', '키위*2', '귤*2'] : Array.from({ length: count }, (_, i) => `P${i}`),
      200000
    );
    // Discard any frames simulated during page load, including rotating bodies.
    session.loadStage(session.currentStage);
    session.simulation.resetPhysicsTick();
    session.setWinnerRange(0, 0);
    game._lastTime = time;
    random = 48;
    tick();
    const readyMs = medianFrame(tick);
    const label = `${map}/${count}`;
    await record(`${label} ready`);
    const generation = session.prepareStart();
    if (generation === null || !session.activate(generation)) throw Error('Round did not start');
    camera.startFollowingMarbles();
    for (let i = 0; i < 20; i++) tick();
    const raceMs = medianFrame(tick);
    await record(`${label} running`);
    const row = { map, count, readyMs, raceMs };
    if (map === 0) {
      // Stress just the marble painter in a dense view. Mutate detached
      // render snapshots, leaving Box2D and the recorded race untouched.
      const { marbles } = session.getRenderStates(0.5);
      marbles.forEach((m, i) => {
        m.position = { x: 4 + (i % 35) * 0.5, y: -4 + (Math.floor(i / 35) % 23) * 0.5, angle: 0 };
      });
      camera.initializePosition({ x: 12, y: 2 }, 1);
      const frame = {
        stage: session.currentStage,
        camera,
        theme: game._theme,
        entities: [],
        marbles,
        result: null,
        winners: [],
        winnerRange: { start: 0, end: 0 },
        size: { x: renderer.width, y: renderer.height },
        effects: { particles: [], skillEffects: [] },
        alpha: 0,
        skillsEnabled: true,
        sponsorImage: null,
      };
      row.packedMs = medianFrame(() => renderer.render(frame, []));
      await record(`${label} packed`);
    }
    rows.push(row);
  }
  return { rows, frames };
}

async function measure(directory) {
  const root = resolve(directory);
  assert.ok(existsSync(join(root, 'index.html')), `Build first. No index.html in ${root}`);
  const { browser: engine, ...settings } = profiles[values.profile];
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ ...settings, locale: 'ko-KR' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost') return route.abort();
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^(assets\/)?[A-Za-z0-9_.-]+$/.test(name) || !existsSync(join(root, name)))
        return route.fulfill({ status: 404 });
      return route.fulfill({ path: join(root, name) });
    });
    await page.goto('http://localhost/');
    await page.waitForFunction(() => window.roulette?.isReady && window.roulette.getCount() === 6);
    const data = await page.evaluate(measureInPage, !!values.baseline);
    assert.deepEqual(errors, []);
    console.log(root, values.profile, 'ms/frame, median of 9 batches after warm-up');
    console.table(data.rows);
    return data.frames;
  } finally {
    await browser.close();
  }
}

async function main() {
  assert.ok(Object.hasOwn(profiles, values.profile), 'Choose desktop, retina or mobile');
  const before = values.baseline && (await measure(values.baseline));
  const after = await measure(values['dist-dir']);
  if (before) {
    for (const [label, frame] of Object.entries(before)) assert.deepEqual(after[label], frame, label);
    console.log(Object.keys(before).length, 'frames match in size, tick, camera and RGBA pixels.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
