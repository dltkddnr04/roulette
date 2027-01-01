const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { Roulette } = loadTypeScriptModule('src/roulette.ts');

function event(type, properties = {}) {
  return Object.assign(new Event(type, { cancelable: true }), properties);
}

test('canvas input releases on window and handles popup and context menu', (t) => {
  const canvas = new EventTarget();
  canvas.style = {};
  const windowTarget = new EventTarget();
  global.window = windowTarget;
  t.after(() => {
    delete global.window;
  });
  const game = Object.create(Roulette.prototype);
  const input = [];
  let closes = 0;
  game._renderer = {
    canvas,
    closeResultPopup: () => {
      closes++;
    },
  };
  void game.mouseHandler; // Install the bound method before replacing it in this fixture.
  game.mouseHandler = (name, e) => input.push([name, e.type]);
  game.resultCloseHitAt = () => true;
  game.attachEvent();
  canvas.dispatchEvent(event('pointerdown'));
  windowTarget.dispatchEvent(event('pointerup'));
  windowTarget.dispatchEvent(event('pointerup'));
  canvas.dispatchEvent(event('pointermove'));
  canvas.dispatchEvent(event('dblclick'));
  canvas.dispatchEvent(event('click'));
  const menu = event('contextmenu');
  canvas.dispatchEvent(menu);
  assert.deepEqual(input, [
    ['MouseDown', 'pointerdown'],
    ['MouseUp', 'pointerup'],
    ['MouseMove', 'pointermove'],
    ['DblClick', 'dblclick'],
  ]);
  assert.equal(closes, 1);
  assert.equal(canvas.style.cursor, 'pointer');
  assert.equal(menu.defaultPrevented, true);
});

test('pointer cancellation releases a pressed canvas control', (t) => {
  const canvas = new EventTarget();
  canvas.style = {};
  global.window = new EventTarget();
  t.after(() => {
    delete global.window;
  });
  const game = Object.create(Roulette.prototype);
  const input = [];
  game._renderer = { canvas };
  void game.mouseHandler; // Install the bound method before replacing it in this fixture.
  game.mouseHandler = (name) => input.push(name);
  game.resultCloseHitAt = () => false;
  game.attachEvent();
  canvas.dispatchEvent(event('pointerdown'));
  window.dispatchEvent(event('pointercancel'));
  window.dispatchEvent(event('pointerup'));
  assert.deepEqual(input, ['MouseDown', 'MouseUp']);
});

test('detaching canvas input removes both idle and pressed listeners', () => {
  const canvas = new EventTarget();
  canvas.style = {};
  const target = new EventTarget();
  const calls = [];
  const { bindCanvasInput } = loadTypeScriptModule('src/roulette/canvasInput.ts');
  const detach = bindCanvasInput(
    canvas,
    target,
    (name) => calls.push(name),
    () => false,
    () => {}
  );
  canvas.dispatchEvent(event('pointerdown'));
  detach();
  detach();
  target.dispatchEvent(event('pointerup'));
  canvas.dispatchEvent(event('pointermove'));
  assert.deepEqual(calls, ['MouseDown']);
});
