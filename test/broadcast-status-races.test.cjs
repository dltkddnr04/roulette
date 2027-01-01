const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { BroadcastHost } = loadTypeScriptModule('src/broadcast/host.ts');

function fixture(t) {
  const room = new EventTarget();
  room.status = 'connected';
  room.controlStream = () => true;
  const host = new BroadcastHost(room);
  t.after(() => host.dispose());
  return host;
}

test('a status response cannot resurrect a platform after explicit disconnect', async (t) => {
  const host = fixture(t);
  const late = Promise.withResolvers();
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/forget')) return new Response(null, { status: 204 });
    if (++checks === 1) return Response.json({ available: ['twitch'], saved: ['twitch'] });
    return late.promise;
  });
  await host.checkAvailable();
  assert.equal(host.snapshot().connections.twitch.saved, true);
  const checking = host.checkAvailable(true);
  assert.equal(await host.disconnect('twitch'), true);
  late.resolve(Response.json({ available: ['twitch'], saved: ['twitch'] }));
  await checking;
  assert.equal(host.snapshot().connections.twitch.saved, false);
});

test('an older availability check cannot overwrite a newer check', async (t) => {
  const host = fixture(t);
  const late = Promise.withResolvers();
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++checks === 1 ? late.promise : Response.json({ available: ['chzzk'], saved: [] })
  );
  const first = host.checkAvailable(true);
  await host.checkAvailable(true);
  late.resolve(Response.json({ available: ['twitch'], saved: ['twitch'] }));
  await first;
  assert.deepEqual(host.snapshot().available, ['chzzk']);
  assert.notEqual(host.snapshot().connections.twitch.saved, true);
});

test('activation waits for the latest availability check before deciding whether to restore', async (t) => {
  const host = fixture(t);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    if (++checks === 1) {
      signal.addEventListener('abort', () => first.reject(new Error('cancelled')), { once: true });
      return first.promise;
    }
    return second.promise;
  });
  // A disconnected room prevents any actual provider connection.
  const activation = host.activate();
  const refresh = host.checkAvailable(true);
  await new Promise(setImmediate);
  assert.equal(host.snapshot().activation, 'checking');
  second.resolve(Response.json({ available: [], saved: [] }));
  await Promise.all([activation, refresh]);
});

test('a stale response cannot recreate a badge after a disconnect with no prior badge', async (t) => {
  const entries = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => entries.set(key, value),
        removeItem: (key) => entries.delete(key),
      },
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  });
  const host = fixture(t);
  const late = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url) =>
    url.endsWith('/forget') ? new Response(null, { status: 204 }) : late.promise
  );
  const check = host.checkAvailable(true);
  await host.disconnect('twitch');
  late.resolve(Response.json({ available: ['twitch'], saved: ['twitch'] }));
  await check;
  assert.equal(entries.has('mbr_broadcast_badge_twitch'), false);
});

test('overlapping remembered links serialize cookie changes and logout waits for the newest pending save', async (t) => {
  const room = new EventTarget();
  room.status = 'connected';
  room.currentSnapshot = { mode: 'broadcast' };
  const starts = [];
  room.controlStream = (message) => {
    if (message.action === 'start') starts.push(message.id);
    return true;
  };
  const host = new BroadcastHost(room);
  t.after(() => host.dispose());
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const writes = [];
  room.streamRequest = async (_source, action, { id }) => {
    assert.equal(action, 'remember');
    writes.push(id);
    return (writes.length === 1 ? first : second).promise;
  };
  const forgotten = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    forgotten.push(url);
    return new Response(null, { status: 204 });
  });
  const start = () => {
    host.connect('toonation', 'https://toon.at/widget/alertbox/test');
    room.dispatchEvent(
      new CustomEvent('room', {
        detail: { type: 'broadcast.status', id: starts.at(-1), source: 'toonation', status: 'live' },
      })
    );
  };
  start();
  start();
  assert.equal(starts.length, 2);
  assert.deepEqual(writes, [starts[0]]);
  first.resolve(new Response(null, { status: 204 }));
  await new Promise(setImmediate);
  assert.deepEqual(writes, starts);
  const logout = host.disconnect('toonation');
  await new Promise(setImmediate);
  assert.deepEqual(forgotten, []);
  second.resolve(new Response(null, { status: 204 }));
  assert.equal(await logout, true);
  assert.deepEqual(forgotten, ['/api/broadcast/toonation/forget']);
  assert.equal(host.snapshot().connections.toonation.saved, false);
  assert.equal(host.snapshot().connections.toonation.saving, false);
});
