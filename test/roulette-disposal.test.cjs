const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { FrameScheduler } = loadTypeScriptModule('src/roulette/frameScheduler.ts');
const { Roulette } = loadTypeScriptModule('src/roulette.ts');
const { RouletteRenderer } = loadTypeScriptModule('src/rouletteRenderer.ts');

test('disposal is idempotent and releases owned resources', (t) => {
  const calls = [];
  global.document = { removeEventListener: (type) => calls.push(type) };
  global.window = {
    requestAnimationFrame: () => 3,
    requestIdleCallback: () => 4,
    cancelAnimationFrame: (id) => calls.push(['frame', id]),
    cancelIdleCallback: (id) => calls.push(['idle', id]),
  };
  t.after(() => {
    delete global.document;
    delete global.window;
  });
  const game = Object.create(Roulette.prototype);
  const catchUp = new AbortController();
  Object.assign(game, {
    _removeFairnessListener: () => calls.push('fairness listener'),
    _frames: new FrameScheduler(assert.fail, assert.fail),
    _catchUp: catchUp,
    _roundHistory: { drain: () => null },
    _cancelActiveFairnessDraw: () => calls.push('draw'),
    _invalidateRecording: () => calls.push('recording'),
    _detachCanvasInput: () => calls.push('input'),
    _uiObjects: [{ onWheel() {} }],
    _roundSession: { dispose: () => calls.push('session') },
    _sponsorManager: { dispose: () => calls.push('sponsors') },
    _renderer: {
      canvas: { removeEventListener: (type) => calls.push(type) },
      dispose: () => calls.push('renderer'),
    },
    _fairnessCoordinator: { dispose: () => calls.push('coordinator') },
    _ownsFairnessCoordinator: true,
  });
  game._frames.request();
  game._frames.offerPhysics(100, 8, 1000, 1);
  game.dispose();
  game.dispose();
  assert.equal(catchUp.signal.aborted, true);
  assert.deepEqual(calls, [
    'fairness listener',
    'visibilitychange',
    ['frame', 3],
    ['idle', 4],
    'draw',
    'recording',
    'input',
    'wheel',
    'session',
    'sponsors',
    'renderer',
    'coordinator',
  ]);
});

test('disposal during renderer initialization cannot install a new round', async () => {
  let complete;
  let initialized = false;
  const game = Object.create(Roulette.prototype);
  game._renderer = {
    init: () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  };
  game._init = () => {
    initialized = true;
  };
  const pending = game._initialize();
  game._disposed = true;
  complete();
  await pending;
  assert.equal(initialized, false);
});

test('renderer releases its observer, canvas and window listeners', async (t) => {
  const calls = [];
  const canvas = new EventTarget();
  canvas.getContext = () => ({});
  canvas.getBoundingClientRect = () => ({ width: 0, height: 0 });
  canvas.remove = () => calls.push('canvas');
  const media = new EventTarget();
  global.document = { createElement: () => canvas, body: { appendChild() {} } };
  global.window = Object.assign(new EventTarget(), { matchMedia: () => media, devicePixelRatio: 1 });
  global.ResizeObserver = class {
    observe() {
      calls.push('observe');
    }
    disconnect() {
      calls.push('disconnect');
    }
  };
  t.after(() => {
    delete global.document;
    delete global.window;
    delete global.ResizeObserver;
  });
  const renderer = new RouletteRenderer();
  await renderer.init();
  renderer.dispose();
  renderer.dispose();
  assert.deepEqual(calls, ['observe', 'disconnect', 'canvas']);
  assert.equal(renderer._dprMediaQueryList, null);
});

test('an owned coordinator keeps its persisted ready draw when the game closes', () => {
  const game = Object.create(Roulette.prototype);
  let invalidations = 0;
  game._standby = { invalidate() {} };
  game._roundHistory = { cancel: () => null };
  game._disposed = true;
  game._ownsFairnessCoordinator = true;
  game._fairnessCoordinator = {
    invalidateStart() {
      invalidations++;
    },
  };
  game._cancelActiveFairnessDraw('view closed');
  assert.equal(invalidations, 0);
  game._ownsFairnessCoordinator = false;
  game._cancelActiveFairnessDraw('shared coordinator view closed');
  assert.equal(invalidations, 1);
});
