const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { sameReplayIdentity } = loadTypeScriptModule('src/app/replayIdentity.ts');

const replay = {
  version: 1,
  seed: 42,
  mapIndex: 2,
  skillsEnabled: true,
  winnerRange: { start: 0, end: 1 },
  participants: ['A', 'B'],
};

test('replay identity respects participant order and legacy ruleset defaults', () => {
  assert.equal(sameReplayIdentity(replay, { ...replay, rulesetVersion: 1 }), true);
  assert.equal(sameReplayIdentity(replay, { ...replay, rulesetVersion: 2 }), false);
  assert.equal(sameReplayIdentity(replay, { ...replay, participants: ['B', 'A'] }), false);
});

test('replay identity checks every deterministic input', () => {
  for (const patch of [
    { version: 2 },
    { seed: 43 },
    { mapIndex: 3 },
    { skillsEnabled: false },
    { winnerRange: { start: 1, end: 1 } },
    { winnerRange: { start: 0, end: 2 } },
    { participants: ['A'] },
  ])
    assert.equal(sameReplayIdentity(replay, { ...replay, ...patch }), false);
});
