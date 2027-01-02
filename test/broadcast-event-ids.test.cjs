const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');

test('provider duplicate windows keep the last 2048 accepted IDs in FIFO order, including wraparound', () => {
  const { RecentEventIds } = load('src/broadcast/providers/recentEventIds.ts');
  const seen = new RecentEventIds();
  const prior = new Set();
  for (let i = 0; i < 10000; i++) {
    for (const key of [String(i), String(i - 1), String(i - 2047), String(i - 2048), String(i)]) {
      const accepted = !prior.has(key);
      assert.equal(seen.accept(key), accepted);
      if (!accepted) continue;
      prior.add(key);
      if (prior.size > 2048) prior.delete(prior.values().next().value);
    }
  }
  seen.clear();
  for (const key of prior) assert.equal(seen.accept(key), true);
  assert.equal(seen.accept([...prior][0]), false);
});
