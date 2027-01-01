const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { validateReplayDescriptor } = load('src/replay.ts');
const { validateRoomReplay } = load('src/room/protocol/replay.ts');

const replay = () => ({
  version: 1,
  rulesetVersion: 2,
  seed: 'seed',
  mapIndex: 0,
  participants: ['Alice/2*3', 'Bob'],
  winnerRange: { start: 0, end: 2 },
  skillsEnabled: true,
});

test('both boundaries copy the descriptor, retaining original participant strings', () => {
  for (const validate of [(value) => validateReplayDescriptor(value, 1), validateRoomReplay]) {
    const input = replay();
    const output = validate(input);
    assert.deepEqual(output, input);
    assert.notEqual(output, input);
    assert.notEqual(output.participants, input.participants);
    assert.notEqual(output.winnerRange, input.winnerRange);
    input.participants[0] = 'changed';
    input.winnerRange.end = 99;
    assert.equal(output.participants[0], 'Alice/2*3');
    assert.equal(output.winnerRange.end, 2);
    output.participants[1] = 'other';
    output.winnerRange.start = 1;
    assert.equal(input.participants[1], 'Bob');
    assert.equal(input.winnerRange.start, 0);
  }
});

test('shared invalid values retain local errors and wire nulls', () => {
  for (const [patch, message] of [
    [{ version: 2 }, /unsupported version/],
    [{ rulesetVersion: 3 }, /unsupported ruleset/],
    [{ seed: Number.NaN }, /seed/],
    [{ seed: Infinity }, /seed/],
    [{ mapIndex: -1 }, /mapIndex/],
    [{ participants: [] }, /participants/],
    [{ participants: ['A/0'] }, /participants/],
    [{ participants: ['A*1001'] }, /participant count/],
    [{ winnerRange: { start: 2, end: 1 } }, /winnerRange/],
    [{ winnerRange: { start: -1, end: 0 } }, /winnerRange/],
    [{ skillsEnabled: 1 }, /skillsEnabled/],
  ]) {
    assert.throws(() => validateReplayDescriptor({ ...replay(), ...patch }, 1), message);
    assert.equal(validateRoomReplay({ ...replay(), ...patch }), null);
  }
  assert.throws(() => validateReplayDescriptor(null, 1), /expected an object/);
  assert.equal(validateRoomReplay(null), null);
});

test('local map bounds and range clipping policy remain distinct from the wire limit', () => {
  const input = { ...replay(), mapIndex: 5000, winnerRange: { start: 999, end: 2000 } };
  assert.throws(() => validateReplayDescriptor(input, 5000), /mapIndex/);
  assert.deepEqual(validateReplayDescriptor(input, 5001).winnerRange, input.winnerRange);
  assert.equal(validateRoomReplay(input), null);
  assert.ok(validateRoomReplay({ ...input, winnerRange: { start: 999, end: 999 } }));
  assert.throws(() => validateReplayDescriptor({ ...replay(), mapIndex: 1 }, 1), /mapIndex/);
  assert.ok(validateRoomReplay({ ...replay(), mapIndex: 1 }));
});

test('wire string and record limits do not narrow the local boundary', () => {
  for (const patch of [
    { seed: 'x'.repeat(257) },
    { seed: 'a\nb' },
    { participants: ['x'.repeat(257)] },
    { participants: ['a\nb'] },
  ]) {
    assert.ok(validateReplayDescriptor({ ...replay(), ...patch }, 1));
    assert.equal(validateRoomReplay({ ...replay(), ...patch }), null);
  }
  assert.ok(validateRoomReplay({ ...replay(), seed: '' }));
  assert.ok(validateRoomReplay({ ...replay(), seed: 'x'.repeat(256) }));
  assert.ok(validateRoomReplay({ ...replay(), participants: ['A*1000'] }));
  const sparse = new Array(2);
  sparse[0] = 'A';
  assert.ok(validateReplayDescriptor({ ...replay(), participants: sparse }, 1));
  assert.equal(validateRoomReplay({ ...replay(), participants: sparse }), null);
  const range = Object.assign([], { start: 0, end: 0 });
  assert.deepEqual(validateReplayDescriptor({ ...replay(), winnerRange: range }, 1).winnerRange, { start: 0, end: 0 });
  assert.equal(validateRoomReplay({ ...replay(), winnerRange: range }), null);
});
