const { test, expect } = require('@playwright/test');

test('reused canvas regions match live painting through scene and result changes', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady && window.roulette.getCount() === 6);
  const report = await page.evaluate(() => {
    const game = window.roulette;
    const session = game._roundSession;
    const renderer = game._renderer;
    const camera = game._camera;
    // The reference takes the ordinary paint path in the same browser, so
    // no platform-specific font or antialiasing golden files are needed.
    const reference = new renderer.constructor();
    reference._canvas = document.createElement('canvas');
    // Attach both canvases so text uses the same inherited document language.
    document.body.appendChild(reference.canvas);
    reference.ctx = reference.canvas.getContext('2d', { alpha: false });
    reference._winnerGrid.capture = () => {};
    const mismatches = [];
    let sceneDraws = 0;
    const scene = renderer.renderScene.bind(renderer);
    renderer.renderScene = (p) => {
      sceneDraws++;
      return scene(p);
    };
    game.setMap(0);
    game.setSeed(127);
    game.setMarbles(['하나*2', '둘*2', '셋*2']);
    camera.initializePosition();
    const params = {
      ...session.getRenderStates(0),
      camera,
      stage: session.currentStage,
      sponsorImage: null,
      theme: game._theme,
      alpha: 0,
      preview: true,
      skillsEnabled: true,
      effects: { particles: [], skillEffects: [] },
      winnerRange: { start: 0, end: 0 },
      winners: [],
      result: null,
    };
    function resize(height) {
      for (const view of [renderer, reference]) view.resize([{ contentRect: { width: 1280, height } }]);
      params.size = { x: renderer.width, y: renderer.height };
    }
    function compare(label) {
      renderer.render(params, []);
      reference.render({ ...params, preview: false }, []);
      const { width, height } = renderer.canvas;
      const pixels = (view) => new Uint32Array(view.ctx.getImageData(0, 0, width, height).data.buffer);
      const actual = pixels(renderer);
      const expected = pixels(reference);
      const offset = actual.findIndex((color, i) => color !== expected[i]);
      if (offset !== -1) mismatches.push([label, offset % width, Math.floor(offset / width)]);
    }
    resize(720);
    compare('initial');
    compare('warm');
    const before = sceneDraws;
    compare('still');
    const reused = before === sceneDraws;
    for (const view of [renderer, reference]) view.ctx.globalAlpha = 0.65;
    compare('translucent');
    for (const view of [renderer, reference]) view.ctx.globalAlpha = 1;
    game.setTheme('light');
    params.theme = game._theme;
    compare('theme');
    params.winnerRange = { start: 1, end: 3 };
    compare('range');
    params.skillsEnabled = false;
    compare('skills');
    camera.initializePosition({ x: 14, y: 3 }, 1.03);
    compare('pan');
    compare('settled');
    renderer.canvas.dispatchEvent(new Event('contextlost'));
    const invalidated = !renderer._preview.key;
    compare('restored');
    // Rounding the backing height up means the bottom row blends with the
    // preceding frame. The unchanged scene must still be repainted.
    resize(720 + 1 / window.devicePixelRatio);
    compare('fractional');
    compare('fractional repeat');
    compare('fractional third');
    const fractionalBypassed = !renderer._preview.key;
    resize(720);
    const rotating = params.entities.find((e) => params.stage.entities[e.id].props.angularVelocity);
    camera.initializePosition({ x: rotating.x, y: rotating.y }, 1);
    compare('rotating');
    compare('rotating repeat');
    const rotatingBypassed = !renderer._preview.key;
    params.preview = false;
    params.entities = [];
    params.marbles = [];
    const winners = Array.from({ length: 99 }, (_, id) => ({ id, hue: id * 3, name: `긴 이름 ABC ${id}` }));
    Object.assign(params, { result: winners, winners, winnerRange: { start: 0, end: 98 } });
    compare('many winners');
    compare('grid');
    for (const view of [renderer, reference]) view.ctx.globalAlpha = 0.65;
    compare('translucent grid');
    for (const view of [renderer, reference]) view.ctx.globalAlpha = 1;
    const captured = !!renderer._winnerGrid.key && !renderer._preview.key;
    const close = renderer._resultCloseRect;
    const hit = renderer.getResultCloseHitAt(close.x + close.w / 2, close.y + close.h / 2);
    params.winnerRange = { start: 7, end: 105 };
    compare('offset');
    game.setTheme('dark');
    params.theme = game._theme;
    compare('dark grid');
    resize(640);
    compare('resized grid');
    compare('warm grid');
    renderer.closeResultPopup();
    reference.closeResultPopup();
    compare('closed');
    const released = !renderer._winnerGrid.key && !renderer._resultCloseRect;
    params.result = winners.slice().reverse();
    compare('next result');
    reference.canvas.remove();
    return { mismatches, reused, invalidated, fractionalBypassed, rotatingBypassed, captured, hit, released };
  });
  expect(report).toEqual({
    mismatches: [],
    reused: true,
    invalidated: true,
    fractionalBypassed: true,
    rotatingBypassed: true,
    captured: true,
    hit: true,
    released: true,
  });
});

test('the progress worker transfers a grid once per map and releases each worker', async ({ page }) => {
  await page.addInitScript(() => {
    window.grids = [];
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options);
        if (!String(url).includes('progressMapWorker')) return;
        const record = { valid: false, terminated: false };
        window.grids.push(record);
        this.addEventListener('message', ({ data }) => {
          record.valid = data.dist instanceof Float32Array && data.dist.length === data.cols * data.rows;
        });
        const stop = this.terminate.bind(this);
        this.terminate = () => {
          record.terminated = true;
          stop();
        };
      }
    };
  });
  await page.goto('/join?room=1234567890');
  await expect(page.locator('#participant-display-name')).toBeVisible();
  expect(await page.evaluate(() => window.grids)).toEqual([]);
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady && window.roulette.getCount() === 6);
  const ready = { valid: true, terminated: true };
  await expect.poll(() => page.evaluate(() => window.grids)).toEqual([ready]);
  await page.evaluate(() => window.roulette.setMap(1));
  await expect.poll(() => page.evaluate(() => window.grids)).toEqual([ready, ready]);
  await page.evaluate(() => window.roulette.setMap(0));
  expect(await page.evaluate(() => window.grids)).toEqual([ready, ready]);
});

test('high-refresh frames interpolate motion between identical 10ms physics ticks without a worker', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.Worker = class extends Worker {
      constructor(url, options) {
        if (String(url).includes('progressMapWorker')) throw new Error('Worker disabled');
        super(url, options);
      }
    };
  });
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady && window.roulette.getCount() === 6);
  const runs = await page.evaluate(async () => {
    const game = window.roulette;
    game._scheduleUpdateFrame = () => {};
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const session = game._roundSession;
    const render = game._render.bind(game);
    return [60, 120, 144, 240].map((hz) => {
      game.reset();
      game.setMap(0);
      game.setSeed(4932);
      game.setMarbles(['A*3', 'B*3'], 200000);
      const generation = session.prepareStart();
      if (!session.activate(generation)) throw Error('Activation failed');
      game._camera.startFollowingMarbles();
      game._lastTime = 1000;
      let draws = 0;
      let interpolated = 0;
      let lastTick;
      let lastY;
      game._render = (alpha, frame) => {
        draws++;
        const tick = session.getPhysicsTick();
        const y = frame.marbles.find((m) => m.id === 0).position.y;
        if (tick === lastTick && y !== lastY) interpolated++;
        lastTick = tick;
        lastY = y;
        render(alpha, frame);
      };
      for (let i = 1; i <= hz; i++) {
        if (hz > 60) session.prepareNextStep(generation);
        game._update(1000 + (i * 1000) / hz);
      }
      const positions = session.getRenderStates(1).marbles.map(({ id, position }) => [id, position]);
      return { hz, draws, interpolated, ticks: session.getPhysicsTick(), positions };
    });
  });
  for (const run of runs) {
    expect(run.draws).toBe(run.hz);
    expect(run.ticks).toBe(100);
    expect(run.positions).toEqual(runs[0].positions);
    if (run.hz > 100) expect(run.interpolated).toBeGreaterThanOrEqual(run.hz - 103);
  }
});
