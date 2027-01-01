const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { validateFairnessEvent, validateFairnessExport } = load('src/fairness.ts');

function prepared(size = 3) {
  const name = 'A+B';
  return {
    version: 2,
    eventId: 'p',
    timestamp: 0,
    type: 'drawPrepared',
    drawId: 'draw',
    epochId: 'start',
    seed: 'test',
    mapIndex: 0,
    mapTitle: 'Race',
    rawParticipantInputs: [name],
    winnerRange: { start: 0, end: 0 },
    skillsEnabled: true,
    fairnessEnabledAtDraw: true,
    policy: { id: 'strict-balance-v1', version: 1 },
    members: ['a', 'b', 'd'].map((participantId) => ({
      participantId,
      displayName: participantId.toUpperCase(),
      active: true,
      excluded: false,
      included: participantId !== 'd',
      effectiveBalance: 0,
    })),
    entries: [
      {
        entryId: 'e',
        displayName: name,
        rawInput: name,
        memberIds: ['a', 'b'],
        weight: 1,
        count: size,
        marbleIds: Array.from({ length: size }, (_, i) => size - 1 - i),
      },
    ],
  };
}
test('canonical preparations remain detached and support historical rosters larger than the current game limit', () => {
  for (const count of [1, 2, 1000, 1001, 9000]) {
    const event = prepared(count);
    const canonical = validateFairnessEvent(event);
    assert.deepEqual(canonical, event);
    event.entries[0].memberIds.length = 0;
    event.entries[0].marbleIds[0] = -1;
    assert.deepEqual(canonical.entries[0].memberIds, ['a', 'b']);
    assert.equal(canonical.entries[0].marbleIds[0], count - 1);
  }
});

for (const field of ['marbleIds', 'memberIds', 'members', 'entries', 'rawParticipantInputs']) {
  test(`a sparse ${field} array cannot become a prepared snapshot`, () => {
    const event = prepared();
    const values = event[field] ?? event.entries[0][field];
    delete values[0];
    assert.throws(() => validateFairnessEvent(event), /Invalid fairness data/);
  });
}

test('an invalid permutation or reused member cannot become a prepared snapshot', () => {
  for (const count of [3, 1000, 1001, 9000]) {
    for (const value of [-1, 0.5, 0, count, NaN, null, undefined]) {
      const event = prepared(count);
      event.entries[0].marbleIds[0] = value;
      assert.throws(() => validateFairnessEvent(event), /Invalid fairness data/);
    }
  }
  for (const id of ['a', 'unknown', undefined]) {
    const event = prepared();
    event.entries[0].memberIds[1] = id;
    assert.throws(() => validateFairnessEvent(event), /Invalid fairness data/);
  }
  const event = prepared();
  event.entries.push({ ...event.entries[0], entryId: 'second', memberIds: ['a'], count: 1, marbleIds: [3] });
  assert.throws(() => validateFairnessEvent(event), /multiple entries/);
});

test('winner and export arrays cannot skip malformed positions', () => {
  const win = {
    version: 2,
    eventId: 'w',
    timestamp: 1,
    type: 'drawConfirmed',
    drawId: 'draw',
    winners: [{ entryId: 'e', entryDisplayName: 'A+B', members: [{ participantId: 'a', displayName: 'A' }] }],
  };
  const missing = structuredClone(win);
  delete missing.winners[0].members[0];
  assert.throws(() => validateFairnessEvent(missing), /Invalid fairness data/);
  delete win.winners[0];
  assert.throws(() => validateFairnessEvent(win), /Invalid fairness data/);
  assert.throws(() => validateFairnessExport({ version: 2, events: Array(1) }), /Invalid fairness data/);
});
