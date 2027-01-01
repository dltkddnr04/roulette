const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const {
  GAME_PREFERENCES_KEY,
  normalizeWinnerPreferences,
  parseGamePreferences,
  preferredMapIndex,
  readGamePreferences,
  writeGamePreferences,
} = loadTypeScriptModule('src/utils/gamePreferences.ts');

test('game preferences validate individual fields and recover from damaged storage', () => {
  const defaults = parseGamePreferences(null);
  for (const raw of ['{', 'null', '[]', '"text"']) assert.deepEqual(parseGamePreferences(raw), defaults);
  const parsed = parseGamePreferences(
    JSON.stringify({
      winner: { type: 'multi', rank: -1, start: 8, end: 2 },
      mapTitle: 'BubblePop',
      autoRecording: true,
      skills: false,
      theme: 'light',
      showPhotos: false,
      notifications: false,
      replay: { seed: 123 },
    })
  );
  assert.deepEqual(parsed, {
    winner: { type: 'multi', rank: 1, start: 8, end: 8 },
    mapTitle: 'BubblePop',
    autoRecording: true,
    skills: false,
    theme: 'light',
    showPhotos: false,
    notifications: false,
  });
  assert.deepEqual(
    parseGamePreferences(
      '{"winner":{"type":"other","rank":1001,"start":0,"end":1.5},"skills":0,"theme":"other","notifications":"false"}'
    ),
    defaults
  );
  assert.equal(defaults.notifications, true);
  assert.equal(parseGamePreferences('{"theme":"light"}').notifications, true);
});

test('requested winner ranks are independent of current roster and bounded to supported counts', () => {
  assert.deepEqual(normalizeWinnerPreferences('multi', '9', '4', '7'), {
    type: 'multi',
    rank: 9,
    start: 4,
    end: 7,
  });
  assert.deepEqual(normalizeWinnerPreferences('multi', '', '8', '3', 'end'), {
    type: 'multi',
    rank: 1,
    start: 3,
    end: 3,
  });
  assert.deepEqual(normalizeWinnerPreferences('custom', '2000', '4', '2', 'start'), {
    type: 'custom',
    rank: 1000,
    start: 4,
    end: 4,
  });
});

test('map titles resolve against the current catalog and unknown maps fall back safely', () => {
  const maps = [
    { index: 0, title: 'First' },
    { index: 1, title: 'Second' },
  ];
  assert.equal(preferredMapIndex('Second', maps), 1);
  assert.equal(preferredMapIndex('Second', [maps[1], maps[0]]), 1);
  assert.equal(preferredMapIndex('Removed', maps), 0);
  assert.equal(preferredMapIndex(null, maps), 0);
});

test('storage failures leave defaults usable and successful writes contain only preferences', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  });
  const entries = new Map();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: { getItem: (key) => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) },
    },
  });
  const prefs = readGamePreferences();
  prefs.skills = false;
  prefs.notifications = false;
  assert.equal(writeGamePreferences(prefs), true);
  assert.deepEqual(readGamePreferences(), prefs);
  assert.deepEqual([...entries.keys()], [GAME_PREFERENCES_KEY]);
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      get localStorage() {
        throw new Error('denied');
      },
    },
  });
  assert.deepEqual(readGamePreferences(), parseGamePreferences(null));
  assert.equal(writeGamePreferences(prefs), false);
});
