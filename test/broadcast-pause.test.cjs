const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { startSession } = loadTypeScriptModule('src/broadcast/server/session.ts');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const initial = { clientId: 'client', accessToken: 'access', refreshToken: 'refresh', expiresIn: 90 };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fixture(t, options = {}) {
  const timers = new Map();
  const attempts = [];
  const states = [];
  const events = [];
  const grants = [];
  let now = 100000;
  let logins = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const key = Symbol();
    timers.set(key, { fn, delay });
    return key;
  });
  t.mock.method(globalThis, 'clearTimeout', (key) => timers.delete(key));
  const controller = new AbortController();
  const control = startSession({
    signal: controller.signal,
    chat: true,
    donation: false,
    login: (signal) => {
      logins++;
      return options.login ? options.login(signal) : Promise.resolve(initial);
    },
    refresh: (token, signal) => {
      grants.push({ token, signal });
      return options.refresh
        ? options.refresh(token, signal)
        : Promise.resolve({ ...initial, accessToken: 'new', refreshToken: 'rotated' });
    },
    open: (attempt) => attempts.push(attempt),
    change: (state) => states.push(state),
    receive: (event) => events.push(event),
  });
  t.after(() => controller.abort());
  function fire(delay) {
    const entry = [...timers].find(([, timer]) => timer.delay === delay);
    assert.ok(entry, `Missing timer ${delay}`);
    timers.delete(entry[0]);
    entry[1].fn();
  }
  return {
    control,
    controller,
    timers,
    attempts,
    states,
    events,
    grants,
    fire,
    advance: (ms) => {
      now += ms;
    },
    logins: () => logins,
  };
}

test('pause and resume are idempotent and retire every old socket callback', async (t) => {
  const f = fixture(t);
  await settle();
  f.attempts[0].onReady();
  f.control.pause();
  f.control.pause();
  assert.equal(f.attempts[0].signal.aborted, true);
  assert.equal(f.timers.size, 0);
  f.attempts[0].onEvent('stale');
  f.attempts[0].onError('permission');
  f.attempts[0].onReady();
  f.control.resume();
  f.control.resume();
  assert.equal(f.attempts.length, 2);
  assert.equal(f.attempts[1].accessToken, 'access');
  f.attempts[1].onReady();
  f.attempts[1].onEvent('current');
  f.control.pause();
  f.control.resume();
  assert.equal(f.attempts.length, 3);
  assert.equal(f.logins(), 1);
  assert.deepEqual(f.events, ['current']);
  assert.deepEqual(f.states, ['connecting', 'live', 'connecting', 'live', 'connecting']);
});

test('login may finish while paused and is reused on resume', async (t) => {
  const login = deferred();
  const f = fixture(t, { login: () => login.promise });
  f.control.pause();
  login.resolve(initial);
  await settle();
  assert.equal(f.attempts.length, 0);
  assert.equal(f.timers.size, 0);
  f.control.resume();
  assert.equal(f.attempts.length, 1);
  assert.equal(f.logins(), 1);
});

test('resume while login is pending waits for the original grant', async (t) => {
  const login = deferred();
  const f = fixture(t, { login: () => login.promise });
  f.control.pause();
  f.control.resume();
  f.control.pause();
  f.control.resume();
  login.resolve(initial);
  await settle();
  assert.equal(f.attempts.length, 1);
  assert.equal(f.logins(), 1);
});

test('a rotating refresh completes while paused and resumes with its new credentials', async (t) => {
  const refresh = deferred();
  const f = fixture(t, { refresh: () => refresh.promise });
  await settle();
  f.attempts[0].onError('auth');
  assert.equal(f.grants.length, 1);
  f.control.pause();
  assert.equal(f.grants[0].signal.aborted, false);
  f.control.resume();
  assert.equal(f.attempts.length, 1);
  f.control.pause();
  refresh.resolve({ ...initial, accessToken: 'new', refreshToken: 'rotated' });
  await settle();
  assert.equal(f.attempts.length, 1);
  assert.equal(f.timers.size, 0);
  f.control.resume();
  assert.equal(f.attempts[1].accessToken, 'new');
  f.attempts[1].onReady();
  f.attempts[1].onError('auth');
  assert.equal(f.grants[1].token, 'rotated');
  await settle();
});

test('pause cancels retry timers and refreshes expired credentials before reconnecting', async (t) => {
  const f = fixture(t);
  await settle();
  f.attempts[0].onError('network');
  f.control.pause();
  assert.equal(f.timers.size, 0);
  f.advance(100000);
  f.control.resume();
  await settle();
  assert.equal(f.grants.length, 1);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.attempts[1].accessToken, 'new');
});

test('failed refresh while paused is retried on resume, not using the old token', async (t) => {
  const refresh = deferred();
  let calls = 0;
  const f = fixture(t, {
    refresh: () => (++calls === 1 ? refresh.promise : Promise.resolve({ ...initial, accessToken: 'new' })),
  });
  await settle();
  f.attempts[0].onError('auth');
  f.control.pause();
  refresh.reject(new Error('offline'));
  await settle();
  assert.equal(f.timers.size, 0);
  f.control.resume();
  await settle();
  assert.equal(f.grants.length, 2);
  assert.equal(f.attempts[1].accessToken, 'new');
});

test('resuming during a pending refresh connects only after it completes', async (t) => {
  const refresh = deferred();
  const f = fixture(t, { refresh: () => refresh.promise });
  await settle();
  f.attempts[0].onError('auth');
  f.control.pause();
  f.control.resume();
  f.control.pause();
  f.control.resume();
  assert.equal(f.attempts.length, 1);
  assert.equal(f.grants.length, 1);
  refresh.resolve({ ...initial, accessToken: 'fresh' });
  await settle();
  assert.equal(f.attempts.length, 2);
  assert.equal(f.attempts[1].accessToken, 'fresh');
});

test('abort during login or refresh prevents reuse and late callbacks', async (t) => {
  const login = deferred();
  const f = fixture(t, { login: () => login.promise });
  f.control.pause();
  f.controller.abort();
  login.resolve(initial);
  await settle();
  f.control.resume();
  assert.equal(f.attempts.length, 0);
  assert.equal(f.timers.size, 0);
});

test('abort cancels a grant and permanently disables the control', async (t) => {
  const refresh = deferred();
  const f = fixture(t, { refresh: () => refresh.promise });
  await settle();
  f.attempts[0].onError('auth');
  f.control.pause();
  f.controller.abort();
  assert.equal(f.grants[0].signal.aborted, true);
  refresh.resolve(initial);
  await settle();
  f.control.resume();
  assert.equal(f.attempts.length, 1);
  assert.equal(f.timers.size, 0);
});

test('expired non-refreshable credentials require authentication on resume', async (t) => {
  const f = fixture(t, { login: async () => ({ clientId: 'client', accessToken: 'access', expiresIn: 1 }) });
  await settle();
  f.control.pause();
  f.advance(2000);
  f.control.resume();
  assert.equal(f.states.at(-1), 'auth');
  assert.equal(f.attempts.length, 1);
  f.control.pause();
  f.control.resume();
  assert.equal(f.attempts.length, 1);
});

test('an already aborted signal never logs in', () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(startSession({ signal: controller.signal }), undefined);
});
