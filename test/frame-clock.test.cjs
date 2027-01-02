const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { FrameScheduler } = loadTypeScriptModule('src/roulette/frameScheduler.ts');
const { Roulette } = loadTypeScriptModule('src/roulette.ts');

function setup(t, count = 6) {
  const frames = [];
  const idle = [];
  const deltas = [];
  const camera = [];
  const prepared = [];
  global.window = {
    requestAnimationFrame: (callback) => frames.push(callback),
    requestIdleCallback: (callback) => idle.push(callback),
  };
  global.document = { hidden: false };
  t.after(() => {
    delete global.window;
    delete global.document;
  });
  const game = Object.create(Roulette.prototype);
  game._frames = new FrameScheduler(
    (time) => game._update(time),
    (generation) => {
      if (!game._catchUp) game._roundSession.prepareNextStep(generation);
    }
  );
  game._roundSession = {
    generation: 31,
    roundState: 'running',
    hasLiveRace: true,
    currentStage: {},
    advance(delta) {
      deltas.push(delta);
      return 0;
    },
    getRenderStates: () => ({ marbles: Array(count), entities: [] }),
    prepareNextStep: (generation) => prepared.push(generation),
    resetTiming() {},
  };
  game._renderer = { width: 1600, height: 900 };
  game._standings = { forDisplay: (_, marbles) => marbles };
  game._camera = { update: ({ deltaTime }) => camera.push(deltaTime) };
  game._speed = 1;
  game.fastForwarder = { speed: 1 };
  game._render = () => {};
  game._scheduleUpdateFrame();
  return { game, frames, idle, deltas, camera, prepared };
}

test('high-refresh frames keep fractional time and schedule exactly one successor', (t) => {
  const { game, frames, idle, deltas, camera } = setup(t);
  const callback = frames[0];
  game._scheduleUpdateFrame();
  frames.shift()(0);
  let start = 0;
  for (const hz of [60, 120, 144, 165, 240]) {
    for (let i = 1; i <= hz; i++) {
      assert.deepEqual(frames, [callback]);
      frames.shift()(start + (i * 1000) / hz);
      assert.ok(Math.abs(deltas.at(-1) - 1000 / hz) < 1e-9);
    }
    start += 1000;
  }
  assert.equal(deltas[0], 0);
  assert.equal(game._lastTime, start);
  assert.deepEqual(deltas, camera);
  assert.deepEqual(idle, []);
});

test('reset, visibility and replay catch-up cannot charge a frame twice', (t) => {
  // Use exactly representable frame timestamps across the visibility boundary.
  t.mock.method(performance, 'now', () => 1000);
  const { game, frames, deltas } = setup(t);
  game._handleVisibilityChange();
  const reset = game._lastTime;
  frames.shift()(reset - 2);
  frames.shift()(reset + 6.25);
  assert.deepEqual(deltas, [0, 6.25]);
  game._catchUp = {};
  frames.shift()(reset + 15);
  assert.equal(frames.length, 0);
  assert.deepEqual(deltas, [0, 6.25]);
  game._catchUp = null;
  game._scheduleUpdateFrame();
  frames.shift()(reset + 23);
  assert.equal(deltas.at(-1), 8);
});

test('idle preparation is bounded by both browser and display deadlines, visibility and round generation', (t) => {
  const { game, frames, idle, prepared } = setup(t, 1000);
  const available = { timeRemaining: () => 20 };
  let time = 1000;
  t.mock.method(performance, 'now', () => time);
  frames.shift()(time);
  frames.shift()((time += 16.67));
  assert.equal(idle.length, 0);
  const frame = () => frames.shift()((time += 1000 / 120));
  frame();
  frame();
  assert.equal(idle.length, 1);
  idle.shift()({ timeRemaining: () => 1 });
  frame();
  document.hidden = true;
  idle.shift()(available);
  document.hidden = false;
  frame();
  game._catchUp = {};
  idle.shift()(available);
  game._catchUp = null;
  frame();
  time += 9;
  idle.shift()(available);
  assert.deepEqual(prepared, []);
  frames.shift()(time);
  game._roundSession.generation++;
  idle.shift()(available);
  assert.deepEqual(prepared, [31]);
  delete window.requestIdleCallback;
  frame();
  assert.equal(idle.length, 0);
});

test('failed idle scheduling leaves the dense race on synchronous stepping', (t) => {
  const { frames, deltas, prepared } = setup(t, 1000);
  let attempts = 0;
  window.requestIdleCallback = () => {
    attempts++;
    throw new Error('optional API disabled');
  };
  frames.shift()(0);
  frames.shift()(8);
  frames.shift()(16);
  assert.equal(attempts, 1);
  assert.equal(frames.length, 1);
  assert.deepEqual(deltas, [0, 8, 8]);
  assert.deepEqual(prepared, []);
});

test('zero-valued handles and queued callbacks cannot restart a disposed frame loop', (t) => {
  const events = [];
  const callbacks = [];
  const request = (callback) => {
    callbacks.push(callback);
    return 0;
  };
  global.window = {
    requestAnimationFrame: request,
    requestIdleCallback: request,
    cancelAnimationFrame: (id) => events.push(['frame', id]),
    cancelIdleCallback: (id) => events.push(['idle', id]),
  };
  t.after(() => {
    delete global.window;
  });
  const frames = new FrameScheduler(assert.fail, assert.fail);
  for (let i = 0; i < 2; i++) {
    frames.request();
    frames.offerPhysics(1000, 8, 1000, 1);
  }
  frames.dispose();
  frames.dispose();
  callbacks[0](1008);
  callbacks[1]({ timeRemaining: () => 10 });
  frames.request();
  frames.offerPhysics(1008, 8, 1000, 1);
  assert.equal(callbacks.length, 2);
  assert.deepEqual(events, [
    ['frame', 0],
    ['idle', 0],
  ]);
});

test('a host refusing cancellation cannot strand frame resources during teardown', (t) => {
  const cancelled = [];
  global.window = {
    requestAnimationFrame: () => 0,
    requestIdleCallback: () => 1,
    cancelAnimationFrame: () => {
      cancelled.push('frame');
      throw new Error('restricted');
    },
    cancelIdleCallback: () => {
      cancelled.push('idle');
      throw new Error('restricted');
    },
  };
  t.after(() => {
    delete global.window;
  });
  const frames = new FrameScheduler(assert.fail, assert.fail);
  frames.request();
  frames.offerPhysics(100, 8, 1000, 1);
  frames.dispose();
  frames.dispose();
  assert.deepEqual(cancelled, ['frame', 'idle']);
});
