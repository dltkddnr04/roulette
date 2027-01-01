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

test('an owned journal shares unchanged roster data while every public history row remains detached', () => {
  const { FairnessJournal } = load('src/fairness/journal.ts');
  const { createFairnessState } = load('src/fairness/readModel.ts');
  const first = prepared();
  const next = { ...prepared(), eventId: 'p2', drawId: 'draw-2', seed: 'other' };
  next.members[0].effectiveBalance++;
  next.entries[0].marbleIds.reverse();
  const last = { ...structuredClone(next), eventId: 'p3', drawId: 'draw-3' };
  const events = [
    { version: 2, type: 'epochStarted', eventId: 'e', epochId: 'start', timestamp: 0 },
    ...first.members.map((m) => ({
      version: 2,
      eventId: m.participantId,
      timestamp: 0,
      type: 'participantDiscovered',
      participantId: m.participantId,
      displayName: m.displayName,
      active: true,
      excluded: false,
    })),
    first,
    next,
    last,
  ];
  const expected = structuredClone(events);
  const journal = new FairnessJournal();
  journal.install({ events, historyStamp: null });
  const [a, b, c] = journal.projection.draws;
  assert.equal(a.members[1], b.members[1]);
  assert.notEqual(a.members[0], b.members[0]);
  assert.notEqual(a.entries[0], b.entries[0]);
  assert.equal(a.entries[0].memberIds, b.entries[0].memberIds);
  assert.equal(a.rawParticipantInputs, b.rawParticipantInputs);
  assert.equal(b.members, c.members);
  assert.equal(b.entries, c.entries);
  const exported = validateFairnessExport({ version: 2, mode: 'complete', events: journal.events });
  for (const rows of [
    exported.events.slice(-3),
    ...[false, true].map((deferDrawDetails) =>
      createFairnessState(journal.projection, {
        profiles: [],
        mode: 'complete',
        deferDrawDetails,
      }).recentDraws.reverse()
    ),
  ]) {
    rows[1].members[1].displayName = 'changed';
    rows[1].entries[0].memberIds.push('changed');
    rows[1].entries[0].marbleIds.pop();
    rows[1].rawParticipantInputs.push('changed');
    assert.deepEqual(rows[2].members, last.members);
    assert.deepEqual(rows[2].entries, last.entries);
    assert.deepEqual(rows[2].rawParticipantInputs, last.rawParticipantInputs);
  }
  assert.deepEqual(journal.events, expected);
  assert.deepEqual(events, expected);
});

test('roster reuse compares each field and ordered ID without retaining the previous result by mistake', () => {
  const { FairnessJournal } = load('src/fairness/journal.ts');
  const variants = [
    ...Object.entries({
      effectiveBalance: 1,
      displayName: 'Another',
      participantId: 'z',
      active: false,
      included: false,
      excluded: true,
    }).map(([k, v]) => (draw) => {
      draw.members[0][k] = v;
    }),
    ...Object.entries({
      displayName: 'Another',
      rawInput: 'another',
      weight: 2,
      count: 9,
      entryId: 'b',
      memberIds: ['b', 'a'],
      marbleIds: [0, 1, 2],
    }).map(([k, v]) => (draw) => {
      draw.entries[0][k] = v;
    }),
    (draw) => draw.rawParticipantInputs.push('other'),
    (draw) => draw.members.pop(),
    (draw) => draw.entries.pop(),
  ];
  for (const mutate of variants) {
    const events = [prepared(), { ...prepared(), eventId: 'other', drawId: 'other' }];
    mutate(events[1]);
    const expected = structuredClone(events);
    const journal = new FairnessJournal();
    journal.install({ events, historyStamp: null });
    assert.deepEqual(journal.events, expected);
  }
});

test('Fair history limits the seed string without narrowing replay seeds', () => {
  for (const seed of ['', 0, -1.5, 'x'.repeat(512)]) {
    assert.equal(validateFairnessEvent({ ...prepared(), seed }).seed, seed);
  }
  for (const seed of [null, undefined, NaN, Infinity, 'x'.repeat(513)]) {
    assert.throws(() => validateFairnessEvent({ ...prepared(), seed }), /draw preparation/);
  }
});

test('unversioned reservations accept missing metadata but never repair explicit corruption', () => {
  const { readStoredReservation } = load('src/fairness/storage/records.ts');
  const raw = {
    key: 'older',
    reservationId: 'first',
    drawId: 'draw',
    seed: 0,
    winnerMarbleIds: [0],
    winnerEntryIds: ['entry'],
    draft: {},
  };
  assert.deepEqual(readStoredReservation(raw), {
    ...raw,
    profileId: 'default',
    rulesetVersion: 0,
    state: 'ready',
  });
  for (const patch of [
    { profileId: null },
    { profileId: ' ' },
    { profileId: 'x'.repeat(257) },
    { rulesetVersion: null },
    { rulesetVersion: -1 },
    { state: null },
    { state: 'unknown' },
    { claimedAt: null },
    { claimedAt: -1 },
    { seed: Infinity },
    { winnerMarbleIds: new Array(1) },
    { winnerEntryIds: new Array(1) },
  ]) {
    assert.throws(() => readStoredReservation({ ...raw, ...patch }), /reservation is corrupt/);
  }
});
