const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { startSession } = loadTypeScriptModule('src/broadcast/session.ts');
const auth = loadTypeScriptModule('src/broadcast/login.ts');
const twitch = loadTypeScriptModule('src/broadcast/twitch.ts');
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(t, refresh) {
  const timers = new Map();
  const attempts = [];
  const states = [];
  const events = [];
  const grants = [];
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const key = Symbol();
    timers.set(key, { fn, delay });
    return key;
  });
  t.mock.method(globalThis, 'clearTimeout', (key) => timers.delete(key));
  t.mock.method(auth, 'login', async () => ({
    accessToken: 'initial',
    clientId: 'client',
    refreshToken: 'renewal',
    expiresIn: 90,
  }));
  t.mock.method(twitch, 'connectTwitch', (options) => attempts.push(options));
  const api = async (action, body, signal) => {
    grants.push({ action, body, signal });
    const result = await refresh?.(grants.length);
    return {
      ok: true,
      json: async () => ({
        clientId: 'client',
        accessToken: 'updated',
        refreshToken: 'rotated',
        expiresIn: 120,
        ...result,
      }),
    };
  };
  const stop = startSession(
    'twitch',
    api,
    { chat: true, donation: false },
    '',
    (s) => states.push(s),
    (event) => events.push(event)
  );
  t.after(stop);
  await settle();
  async function advance(ms) {
    const match = [...timers].find(([, timer]) => timer.delay === ms);
    assert.ok(match, `No timer for ${ms} ms`);
    timers.delete(match[0]);
    await match[1].fn();
    await settle();
  }
  return { timers, attempts, states, events, grants, stop, advance };
}

test('a scheduled renewal aborts old listeners, rotates the refresh token and ignores stale callbacks', async (t) => {
  const f = await fixture(t);
  const old = f.attempts[0];
  assert.equal(old.chat, true);
  assert.equal(old.donation, false);
  old.onReady();
  old.onEvent('before');
  assert.deepEqual(f.states, ['authorizing', 'connecting', 'live']);
  await f.advance(30000);
  assert.equal(old.signal.aborted, true);
  assert.deepEqual(f.grants[0].body, { refreshToken: 'renewal' });
  assert.equal(f.grants[0].action, 'refresh');
  assert.equal(f.attempts[1].accessToken, 'updated');
  f.attempts[1].onReady();
  old.onEvent('stale');
  old.onError('permission');
  old.onReady();
  f.attempts[1].onEvent('after');
  assert.deepEqual(f.events, ['before', 'after']);
  await f.advance(60000);
  assert.deepEqual(f.grants[1].body, { refreshToken: 'rotated' });
  f.stop();
  f.attempts[2].onEvent('closed');
  assert.deepEqual(f.events, ['before', 'after']);
  assert.equal(f.timers.size, 0);
});

test('a temporary renewal failure retries the grant, not the expired access token', async (t) => {
  const f = await fixture(t, (number) => {
    if (number === 1) throw new TypeError('offline');
  });
  f.attempts[0].onError('auth');
  await settle();
  assert.equal(f.states.at(-1), 'retrying');
  assert.equal(f.attempts.length, 1);
  await f.advance(1000);
  assert.equal(f.grants.length, 2);
  assert.equal(f.attempts[1].accessToken, 'updated');
  f.attempts[1].onError('auth');
  await settle();
  assert.equal(f.states.at(-1), 'auth');
  assert.equal(f.timers.size, 0);
});

test('network reconnects have a bounded backoff', async (t) => {
  const f = await fixture(t);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
    const attempt = f.attempts.at(-1);
    attempt.onError('network');
    assert.equal(attempt.signal.aborted, true);
    assert.equal(f.states.at(-1), 'retrying');
    await f.advance(delay);
  }
  assert.equal(f.attempts.length, 7);
  f.attempts.at(-1).onError('network');
  assert.equal(f.states.at(-1), 'network');
  assert.equal(f.timers.size, 0);
});

test('permission revocation closes immediately without retrying', async (t) => {
  const f = await fixture(t);
  f.attempts[0].onReady();
  f.attempts[0].onError('permission');
  f.attempts[0].onEvent('late');
  assert.equal(f.states.at(-1), 'permission');
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.grants, []);
});

test('stopping during a refresh cannot reopen a connector or retain timers', async (t) => {
  let resolve;
  const f = await fixture(
    t,
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  f.attempts[0].onError('auth');
  await settle();
  f.stop();
  assert.equal(f.grants[0].signal.aborted, true);
  resolve({});
  await settle();
  assert.equal(f.attempts.length, 1);
  assert.equal(f.timers.size, 0);
});
