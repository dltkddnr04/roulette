const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { reconcileCatchUp } = loadTypeScriptModule('src/app/reconcileCatchUp.ts');

const replay = {
  version: 1,
  seed: 42,
  mapIndex: 1,
  skillsEnabled: true,
  winnerRange: { start: 0, end: 0 },
  participants: ['A'],
};
const round = {
  roundId: 'r',
  replay,
  status: 'running',
  playbackSequence: 2,
  playbackEffectiveAt: 100,
  playback: { paused: false },
};
const sample = { round, playbackSequence: 2, playback: { paused: false } };

test('catch-up respects later controls only when their deadline has arrived', () => {
  const latest = { ...round, playbackSequence: 3, playbackEffectiveAt: 200, playback: { paused: true } };
  assert.equal(reconcileCatchUp(sample, latest, 199).playbackSequence, 2);
  assert.equal(reconcileCatchUp(sample, latest, 200).playbackSequence, 3);
  assert.equal(reconcileCatchUp(sample, latest, 200).playback.paused, true);
});

test('catch-up adopts finished status without reviving cancelled or changed rounds', () => {
  assert.equal(reconcileCatchUp(sample, { ...round, status: 'finished' }, 200).round.status, 'finished');
  assert.equal(reconcileCatchUp(sample, { ...round, status: 'cancelled' }, 200), null);
  assert.equal(reconcileCatchUp(sample, { ...round, roundId: 'other' }, 200), null);
  assert.equal(reconcileCatchUp(sample, { ...round, replay: { ...replay, seed: 99 } }, 200), null);
  assert.equal(reconcileCatchUp(sample, null, 200), null);
});
