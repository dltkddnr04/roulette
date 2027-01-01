const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { scheduleBackgroundWork } = loadTypeScriptModule('src/utils/backgroundWork.ts');

function install(t, overrides) {
  for (const [key, value] of Object.entries(overrides)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    });
  }
}

test('cancellation suppresses even a late idle callback without a working native canceller', (t) => {
  let work;
  let cancels = 0;
  install(t, {
    requestIdleCallback: (cb) => {
      work = cb;
      return 0;
    },
    cancelIdleCallback: () => {
      cancels++;
      throw new Error('denied');
    },
  });
  const stop = scheduleBackgroundWork(assert.fail);
  stop();
  stop();
  work();
  assert.equal(cancels, 1);
});

test('a denied idle request falls back to paint, supporting cancellation before and after paint', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frames = [];
  install(t, {
    requestIdleCallback: () => {
      throw new Error('denied');
    },
    requestAnimationFrame: (cb) => frames.push(cb),
  });
  let called = 0;
  const stop = scheduleBackgroundWork(assert.fail);
  stop();
  frames.shift()();
  const cancelTimer = scheduleBackgroundWork(assert.fail);
  frames.shift()();
  cancelTimer();
  scheduleBackgroundWork(() => called++);
  frames.shift()();
  assert.equal(called, 0);
  t.mock.timers.tick(1);
  assert.equal(called, 1);
});

test('the timer fallback handles restricted animation frames too', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  install(t, {
    requestAnimationFrame() {
      throw new Error('denied');
    },
  });
  let called = 0;
  scheduleBackgroundWork(() => called++, 16);
  t.mock.timers.tick(15);
  assert.equal(called, 0);
  t.mock.timers.tick(1);
  assert.equal(called, 1);
});
