const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { Roulette } = load('src/roulette.ts');

const changes = [
  ['setFairnessMode', 'setMode', ['simple'], null],
  ['setFairnessParticipantExcluded', 'setParticipantExcluded', ['alice', true], 150],
  ['addFairnessParticipant', 'addParticipant', ['bob'], 150, 'id'],
  ['setFairnessParticipantActive', 'setParticipantActive', ['bob', false], 150],
  ['renameFairParticipant', 'renameParticipant', ['alice', 'Alice'], 150],
  ['createFairnessProfile', 'createProfile', ['A'], null, { name: 'A' }],
  ['renameFairnessProfile', 'renameProfile', ['B', 'Bob'], null],
  ['selectFairnessProfile', 'selectProfile', ['B'], 0],
  ['duplicateFairnessProfile', 'duplicateProfile', ['A', 'C'], null, { name: 'C' }],
  ['startNewFairnessEpoch', 'startNewEpoch', [], 150],
  ['voidFairnessDraw', 'voidDraw', ['draw'], 150],
  ['importFairnessData', 'importData', [{ version: 1 }], 150],
  ['deleteFairnessData', 'clearData', [], 150],
];

for (const [command, operation, args, delay, result] of changes) {
  test(`${command} preserves prepared worlds and refreshes only affected Fair inputs on success`, async () => {
    const events = [];
    const game = Object.create(Roulette.prototype);
    game._fairnessCoordinator = {
      [operation]: async (...actual) => {
        events.push(actual);
        return result;
      },
    };
    game._invalidateStandby = () => events.push('invalidate');
    game._scheduleFairnessPrecompute = (ms = 150) => events.push(ms);
    game._sharedPreparedRound = {};
    await assert.rejects(game[command](...args), /preparation is in progress/);
    assert.deepEqual(events, []);
    game._sharedPreparedRound = null;
    assert.equal(await game[command](...args), result);
    assert.deepEqual(events, delay === null ? [args] : ['invalidate', args, delay]);
    events.length = 0;
    game._fairnessCoordinator[operation] = async () => {
      throw new Error('storage failure');
    };
    await assert.rejects(game[command](...args), /storage failure/);
    assert.deepEqual(events, delay === null ? [] : ['invalidate']);
  });
}
