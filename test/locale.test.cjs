const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const locale = loadTypeScriptModule('src/localization.ts');

test('language preference, browser changes, persistence and unavailable storage', (t) => {
  const original = Object.fromEntries(
    ['window', 'navigator', 'document'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  t.after(() => {
    for (const [key, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const data = new Map([[locale.LANGUAGE_PREFERENCE_KEY, 'invalid']]);
  const handlers = new Map();
  const storage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  };
  const window = { localStorage: storage, addEventListener: (name, handler) => handlers.set(name, handler) };
  const navigator = { language: 'ja-JP', languages: ['ja-JP'] };
  const document = { documentElement: { lang: '' } };
  for (const [key, value] of Object.entries({ window, navigator, document })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  locale.initializeLocale();
  assert.equal(locale.getLanguagePreference(), 'auto');
  assert.equal(document.documentElement.lang, 'ja');
  assert.equal(locale.translate('Start'), '開始');
  assert.equal(locale.translate('constructor'), 'constructor');
  let updates = 0;
  const unsubscribe = locale.subscribeLocale(() => updates++);
  locale.setLanguagePreference('ko');
  assert.equal(data.get(locale.LANGUAGE_PREFERENCE_KEY), 'ko');
  assert.equal(document.documentElement.lang, 'ko');
  assert.equal(locale.translate('Start'), '시작');
  navigator.languages = ['en-US'];
  navigator.language = 'en-US';
  handlers.get('languagechange')();
  assert.equal(document.documentElement.lang, 'ko');
  locale.setLanguagePreference('auto');
  assert.equal(document.documentElement.lang, 'en');
  navigator.languages = ['ja-JP'];
  handlers.get('languagechange')();
  assert.equal(document.documentElement.lang, 'ja');
  assert.equal(locale.translate('Void this fairness draw?'), 'この抽選を無効にしますか？');
  data.set(locale.LANGUAGE_PREFERENCE_KEY, 'en');
  handlers.get('storage')({ key: locale.LANGUAGE_PREFERENCE_KEY });
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(locale.getLanguagePreference(), 'en');
  assert.ok(updates >= 4);
  unsubscribe();
  Object.defineProperty(window, 'localStorage', {
    get() {
      throw new Error('Storage disabled');
    },
  });
  locale.setLanguagePreference('ja');
  assert.equal(document.documentElement.lang, 'ja');
  locale.setLanguagePreference('bad');
  assert.equal(locale.getLanguagePreference(), 'auto');
  assert.equal(document.documentElement.lang, 'ja');
});

test('Japanese covers application labels and interpolation falls back safely', () => {
  const { Translations } = loadTypeScriptModule('src/data/languages.ts');
  assert.deepEqual(Object.keys(Translations.ja).sort(), Object.keys(Translations.ko).sort());
  locale.setLocale('JA-jp');
  for (const key of ['General', 'Branding & Sponsors', 'Cumulative fairness', 'Join the shared roulette', 'Active']) {
    assert.notEqual(locale.translate(key), key);
  }
  assert.equal(locale.translate('winnerCount', { count: 3 }), '当選者 3人');
  assert.equal(locale.translate('Unknown {name}', { name: 'A' }), 'Unknown A');
  assert.equal(locale.translate('Unresolved {constructor}', {}), 'Unresolved {constructor}');
  locale.setLocale('unknown');
  assert.equal(locale.translate('Start'), 'Start');
});
