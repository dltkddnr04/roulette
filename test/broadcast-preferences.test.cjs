const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { readBroadcastPreferences, saveBroadcastPreferences } = loadTypeScriptModule('src/broadcast/preferences.ts');
const { DEFAULT_COMMANDS, validWonRate } = loadTypeScriptModule('src/broadcast/rules.ts');
const { platforms, REMEMBER_SECONDS } = loadTypeScriptModule('src/broadcast/platforms.ts');
const { platformStatus, readBadgeHints, rememberBadge } = loadTypeScriptModule('src/broadcast/remembered.ts');

const defaults = {
  chat: true,
  donation: true,
  includeVideo: false,
  includeAdBalloon: false,
  multiply: false,
  step: 1000,
  cap: 100,
  commands: DEFAULT_COMMANDS,
  rates: { Bits: 10, Cheese: 1, 'Star Balloon': 100, Cash: 1 },
};

function installWindow(t, window) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  });
}

test('broadcast defaults use the registered KRW rates and recover from malformed values', (t) => {
  let raw = null;
  installWindow(t, { localStorage: { getItem: () => raw } });
  assert.equal(platforms.twitch.wonPerUnit, 10);
  assert.equal(platforms.chzzk.wonPerUnit, 1);
  assert.equal(platforms.soop.wonPerUnit, 100);
  assert.equal(platforms.toonation.wonPerUnit, 1);
  assert.deepEqual(readBroadcastPreferences(), defaults);
  for (raw of ['{', 'null', '[]', '"text"', 'false']) assert.deepEqual(readBroadcastPreferences(), defaults);
  raw = JSON.stringify({ cap: 14, multiply: true });
  assert.deepEqual(readBroadcastPreferences(), { ...defaults, cap: 14, multiply: true });
  raw = JSON.stringify({
    chat: false,
    donation: 'false',
    includeVideo: 'true',
    includeAdBalloon: 'true',
    multiply: 'true',
    step: -1,
    cap: 1001,
    commands: 'bad\ncommand',
    rates: { Bits: 0.001, Cheese: -1, Cash: '2' },
  });
  assert.deepEqual(readBroadcastPreferences(), { ...defaults, chat: false });
});

test('customized rules round-trip through storage with an explicit credential-free allowlist', (t) => {
  const entries = new Map();
  installWindow(t, {
    localStorage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
    },
  });
  const input = {
    chat: false,
    donation: true,
    includeVideo: true,
    includeAdBalloon: true,
    multiply: true,
    step: 2500,
    cap: 42,
    commands: '/join, !play',
    rates: { Bits: 12.25, Cheese: 0.01, 'Star Balloon': 120, Cash: 3.5, token: 'nested-secret' },
    accessToken: 'access-secret',
    overlay: 'https://example.test/private-secret',
    ticket: 'ticket-secret',
    connections: { twitch: 'connection-secret' },
  };
  const expected = {
    chat: false,
    donation: true,
    includeVideo: true,
    includeAdBalloon: true,
    multiply: true,
    step: 2500,
    cap: 42,
    commands: '/join, !play',
    rates: { Bits: 12.25, Cheese: 0.01, 'Star Balloon': 120, Cash: 3.5 },
  };
  assert.deepEqual(saveBroadcastPreferences(input), expected);
  assert.deepEqual(readBroadcastPreferences(), expected);
  assert.deepEqual([...entries.keys()], ['mbr_broadcast_rules_v1']);
  const serialized = [...entries.values()][0];
  assert.doesNotMatch(serialized, /secret|overlay|ticket|connections|accessToken/);
  assert.deepEqual(Object.keys(JSON.parse(serialized)).sort(), Object.keys(expected).sort());
});

test('rate precision is bounded to hundredths and storage denial leaves usable settings', (t) => {
  for (const rate of [0.01, 0.1, 1, 12.25, 1000000]) assert.equal(validWonRate(rate), true);
  for (const rate of [0, -1, 0.001, 1.234, 1000001, Infinity, NaN, '1', null]) assert.equal(validWonRate(rate), false);
  installWindow(t, {
    get localStorage() {
      throw new Error('denied');
    },
  });
  assert.deepEqual(readBroadcastPreferences(), defaults);
  rememberBadge('twitch');
  assert.deepEqual(readBadgeHints(), []);
  const changed = saveBroadcastPreferences({ ...defaults, step: 2000 });
  assert.equal(changed.step, 2000);
  assert.deepEqual(readBroadcastPreferences(), defaults);
});

test('badge expiry is bounded and a delayed status check cannot undo a later change', async (t) => {
  const entries = new Map();
  installWindow(t, {
    localStorage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
      removeItem: (key) => entries.delete(key),
    },
  });
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async () => {
    await gate.promise;
    return Response.json({ available: ['chzzk', 'twitch'], saved: ['chzzk', 'other'] });
  });

  rememberBadge('chzzk');
  const expiry = now + REMEMBER_SECONDS * 1000;
  assert.deepEqual([...entries], [['mbr_broadcast_badge_chzzk', String(expiry)]]);
  clock.mock.mockImplementation(() => now + 1000);
  const result = platformStatus(new AbortController().signal);
  rememberBadge('twitch');
  gate.resolve();
  assert.deepEqual((await result).saved, ['chzzk']);
  assert.deepEqual(readBadgeHints(), ['chzzk', 'twitch']);
  clock.mock.mockImplementation(() => expiry);
  assert.deepEqual(readBadgeHints(), ['twitch']);
  clock.mock.mockImplementation(() => expiry + 1000);
  assert.deepEqual(readBadgeHints(), []);
});

test('stream settings accept legacy rules but require an explicit boolean for video donations', () => {
  const { parseSettings } = loadTypeScriptModule('src/broadcast/control.ts');
  const legacy = { chat: false, donation: true, multiply: false, step: 1000, cap: 4, commands: '' };
  for (const source of ['chzzk', 'toonation']) {
    assert.deepEqual(parseSettings(source, legacy), legacy);
    assert.equal(parseSettings(source, { ...legacy, includeVideo: true }).includeVideo, true);
    assert.equal(parseSettings(source, { ...legacy, includeVideo: 'true' }), null);
  }
  assert.equal(parseSettings('soop', { ...legacy, includeAdBalloon: true }).includeAdBalloon, true);
  assert.equal(parseSettings('soop', { ...legacy, includeAdBalloon: 'true' }), null);
});
