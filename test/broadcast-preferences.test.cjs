const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { readBroadcastPreferences, saveBroadcastPreferences } = loadTypeScriptModule('src/broadcast/preferences.ts');
const { DEFAULT_COMMANDS, validWonRate } = loadTypeScriptModule('src/broadcast/rules.ts');
const { platforms } = loadTypeScriptModule('src/broadcast/platforms.ts');

const defaults = {
  chat: true,
  donation: true,
  multiply: false,
  step: 1000,
  cap: 100,
  commands: DEFAULT_COMMANDS,
  rates: { Bits: 10, Cheese: 1, Cash: 1 },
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
  assert.equal(platforms.toonation.wonPerUnit, 1);
  assert.deepEqual(readBroadcastPreferences(), defaults);
  for (raw of ['{', 'null', '[]', '"text"', 'false']) assert.deepEqual(readBroadcastPreferences(), defaults);
  raw = JSON.stringify({
    chat: false,
    donation: 'false',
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
    multiply: true,
    step: 2500,
    cap: 42,
    commands: '/join, !play',
    rates: { Bits: 12.25, Cheese: 0.01, Cash: 3.5, token: 'nested-secret' },
    accessToken: 'access-secret',
    overlay: 'https://example.test/private-secret',
    ticket: 'ticket-secret',
    connections: { twitch: 'connection-secret' },
  };
  const expected = {
    chat: false,
    donation: true,
    multiply: true,
    step: 2500,
    cap: 42,
    commands: '/join, !play',
    rates: { Bits: 12.25, Cheese: 0.01, Cash: 3.5 },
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
  const changed = saveBroadcastPreferences({ ...defaults, step: 2000 });
  assert.equal(changed.step, 2000);
  assert.deepEqual(readBroadcastPreferences(), defaults);
});
