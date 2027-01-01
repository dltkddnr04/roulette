const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { Roulette } = loadTypeScriptModule('src/roulette.ts');

const replay = {
  version: 1,
  seed: 'test',
  mapIndex: 0,
  participants: ['Alice', 'Bob'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
};
const playback = { speed: 1, fastForward: false };

function fixture() {
  const game = Object.create(Roulette.prototype);
  let tick = 0;
  let resets = 0;
  let snapshots = 0;
  let frames = 0;
  const elapsed = [];
  game._roundSession = {
    isInitialized: true,
    setSeed() {},
    setSkillsEnabled() {},
    setMap() {},
    setParticipants() {},
    setWinnerRange() {},
    prepareStart: () => 1,
    activate: () => true,
    getPhysicsTick: () => tick,
    advanceExactSteps(count) {
      tick += count;
      return count;
    },
    advanceCatchUp(delta) {
      elapsed.push(delta);
      return 0;
    },
    hasPendingPhysicsSteps: () => false,
    resetInterpolationSnapshots() {
      snapshots++;
    },
    reset() {
      resets++;
    },
  };
  game._camera = { initializePosition() {}, startFollowingMarbles() {} };
  game._presentationEffects = { clear() {} };
  game._invalidateRecording = () => {};
  game._createStepCallbacks = () => ({});
  game.applySharedPlaybackState = () => {};
  game._scheduleUpdateFrame = () => {
    frames++;
  };
  game._speed = 1;
  game.fastForwarder = { speed: 1 };
  return { game, elapsed, stats: () => ({ tick, resets, snapshots, frames }) };
}

test('shared replay validates inputs before changing the round', async () => {
  const f = fixture();
  await assert.rejects(
    f.game.startSharedReplayCatchUp(replay, -1, playback, () => 0),
    /physics tick/
  );
  await assert.rejects(
    f.game.startSharedReplayCatchUp(replay, 0, { speed: 0 }, () => 0),
    /playback state/
  );
  assert.deepEqual(f.stats(), { tick: 0, resets: 0, snapshots: 0, frames: 0 });
});

test('shared replay reaches sampled tick and resumes rendering once', async () => {
  const f = fixture();
  assert.equal(await f.game.startSharedReplayCatchUp(replay, 7, playback, () => 12), 7);
  assert.deepEqual(f.elapsed, [12]);
  assert.deepEqual(f.stats(), { tick: 7, resets: 0, snapshots: 1, frames: 1 });
});

test('cancelling a yielding replay prevents late completion resetting a newer round', async () => {
  const f = fixture();
  const pending = f.game.startSharedReplayCatchUp(replay, 10000, playback, () => 0);
  f.game.cancelSharedReplayCatchUp();
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(f.stats().resets, 1);
  assert.equal(f.stats().frames, 1);
});
