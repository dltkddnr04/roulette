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

test('a guest sample cannot replace a world prepared by the host', async () => {
  const { game, stats } = fixture();
  game._sharedPreparedRound = { token: 'reserved' };
  await assert.rejects(
    game.startSharedReplayCatchUp(replay, 1, playback, () => 0),
    /preparation is in progress/
  );
  assert.equal(game._sharedPreparedRound.token, 'reserved');
  assert.deepEqual(stats(), { tick: 0, resets: 0, snapshots: 0, frames: 0 });
});

test('setup failure releases catch-up and lets the next validated replay run', async () => {
  const { game, stats } = fixture();
  game._createStepCallbacks = () => {
    throw new Error('step setup');
  };
  await assert.rejects(
    game.startSharedReplayCatchUp(replay, 1, playback, () => 0),
    /step setup/
  );
  assert.equal(game._catchUp, null);
  game._createStepCallbacks = () => ({});
  assert.equal(await game.startSharedReplayCatchUp(replay, 7, playback, () => 0), 7);
  assert.equal(stats().resets, 1);
});

test('an interrupted local draw is cancelled only after the guest sample passes validation', async () => {
  const { game } = fixture();
  const cancelled = [];
  game._roundSession.roundState = 'running';
  game._cancelActiveFairnessDraw = (reason) => cancelled.push(reason);
  await assert.rejects(game.startSharedReplayCatchUp(replay, -1, playback, () => 0));
  assert.equal(cancelled.length, 0);
  assert.equal(await game.startSharedReplayCatchUp(replay, 4, playback, () => 0), 4);
  assert.equal(cancelled.length, 1);
});

test('a synchronous goal listener cannot overwrite the completed catch-up tick', async () => {
  const { game } = fixture();
  game._createStepCallbacks = (onGoal) => ({ onGoal });
  const step = game._roundSession.advanceExactSteps;
  game._roundSession.advanceExactSteps = (count, callbacks) => {
    callbacks.onGoal({ winner: 'Alice', winners: ['Alice'] });
    return step(count);
  };
  game.dispatchEvent = (event) => {
    assert.equal(event.type, 'goal');
    game._roundSession.getPhysicsTick = () => 0;
  };
  assert.equal(await game.startSharedReplayCatchUp(replay, 7, playback, () => 0), 7);
  assert.equal(game.getPhysicsTick(), 0);
});
