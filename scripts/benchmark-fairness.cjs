// Run this same harness against two checkouts; no network, workers or storage I/O.
const assert = require('node:assert/strict');
const path = require('node:path');

const rootIndex = process.argv.indexOf('--root');
if (rootIndex >= 0) process.chdir(path.resolve(process.argv[rootIndex + 1]));
const { loadTypeScriptModule: load } = require(path.resolve('test/load-typescript.cjs'));
const { stages } = load('src/data/maps.ts');
const { evaluateStrictBalanceEntries, projectFairnessEvents, validateFairnessEvent } = load('src/fairness.ts');
const { FairnessCoordinator, mapMarbleIdsToEntries } = load('src/fairnessCoordinator.ts');
const { IDBFactory } = require('fake-indexeddb');
const { InMemoryFairnessStore, IndexedDbFairnessStore } = load('src/fairnessStore.ts');

const size = 1000;
const names = Array.from({ length: size }, (_, i) => `Participant ${i}`);
const rows = names.map((_, i) => ({ entryId: `entry-${i}`, count: 1 }));
const groups = names.map((id, i) => ({
  id,
  members: Array.from({ length: 3 }, (_, j) => ({
    id: `${i}/${j}`,
    active: (i + j) % 19 !== 0,
    excluded: (i + j) % 11 === 0,
    effectiveBalance: (i * 7 + j) % 29,
  })),
}));
const history = Array.from({ length: 10001 }, (_, n) => {
  const base = { version: 2, eventId: String(n), timestamp: n };
  if (!n) return { ...base, type: 'epochStarted', epochId: 'epoch' };
  const participantId = names[(n - 1) % size];
  return n <= size
    ? {
        ...base,
        type: 'participantDiscovered',
        participantId,
        displayName: participantId,
        active: true,
        excluded: false,
      }
    : { ...base, type: 'participantExclusionChanged', participantId, excluded: n % 3 === 0 };
});

const returningRoster = [
  ...history.slice(0, size + 1),
  ...names.map((participantId, i) => ({
    version: 2,
    eventId: `out-${i}`,
    timestamp: size + i + 1,
    type: 'participantInactive',
    participantId,
  })),
  ...names.map((participantId, i) => ({
    version: 2,
    eventId: `back-${i}`,
    timestamp: 2 * size + i + 1,
    type: 'participantParticipationChanged',
    participantId,
    active: true,
  })),
];

function batch(iterations, operation) {
  const start = performance.now();
  let checksum = 0;
  for (let i = 0; i < iterations; ++i) checksum += operation(i);
  assert.ok(checksum > 0);
  return (performance.now() - start) / iterations;
}

async function measure(run) {
  await run();
  await run();
  const samples = [];
  for (let i = 0; i < 9; ++i) samples.push(await run());
  return Number(samples.sort((a, b) => a - b)[4].toFixed(4));
}

async function createSession(store = new InMemoryFairnessStore()) {
  let counter = 0;
  const session = new FairnessCoordinator({
    store,
    createId: (prefix) => `${prefix}-${++counter}`,
    now: () => counter,
    headlessRunner: async () => {
      throw new Error('Unexpected simulation of an unconstrained draw');
    },
  });
  session.setCurrentParticipantInputs(names);
  await session.setEnabled(true);
  const request = {
    stage: stages[0],
    mapIndex: 0,
    participantInputs: names,
    winnerRange: { start: 0, end: 0 },
    skillsEnabled: true,
    currentSeed: 'benchmark',
  };
  return { session, request };
}

async function prepare() {
  const { session, request } = await createSession();
  const start = performance.now();
  const plan = await session.precompute(request);
  assert.equal(plan.seed, request.currentSeed);
  return { session, elapsed: performance.now() - start };
}

async function retained() {
  if (!global.gc) return null;
  const live = [];
  global.gc();
  const start = process.memoryUsage().heapUsed;
  for (let i = 0; i < 8; ++i) live.push((await prepare()).session);
  global.gc();
  const used = process.memoryUsage().heapUsed - start;
  await Promise.all(live.map((session) => session.dispose?.()));
  return Math.round(used / live.length);
}

// Restore a detached roster history. Every draw changes one balance and
// the physical permutation. The simulated adapter keeps only its wire text.
function repeatedHistory() {
  const width = 100;
  const events = history.slice(0, width + 1);
  const roster = names.slice(0, width);
  for (let round = 0; round < 250; round++) {
    const drawId = `round-${round}`;
    const winner = round % width;
    const id = roster[winner];
    const timestamp = width + round * 2 + 1;
    events.push(
      {
        type: 'drawPrepared',
        eventId: `pre-${round}`,
        timestamp,
        version: 2,
        drawId,
        epochId: 'epoch',
        seed: round,
        mapIndex: 0,
        mapTitle: 'bench',
        rawParticipantInputs: roster,
        winnerRange: { start: 0, end: 0 },
        skillsEnabled: true,
        fairnessEnabledAtDraw: true,
        policy: { id: 'strict-balance-v1', version: 1 },
        members: roster.map((name, i) => ({
          participantId: name,
          displayName: name,
          active: true,
          excluded: false,
          included: true,
          effectiveBalance: Math.floor((round + width - i - 1) / width),
        })),
        entries: roster.map((name, i) => ({
          entryId: `e-${i}`,
          displayName: name,
          rawInput: name,
          memberIds: [name],
          weight: 1,
          count: 1,
          marbleIds: [(i + round) % width],
        })),
      },
      {
        type: 'drawConfirmed',
        eventId: `end-${round}`,
        timestamp: timestamp + 1,
        version: 2,
        drawId,
        winners: [
          {
            entryId: `e-${winner}`,
            entryDisplayName: id,
            marbleId: (winner + round) % width,
            members: [{ participantId: id, displayName: id }],
          },
        ],
      }
    );
  }
  return JSON.stringify(events);
}

async function retainedHistory() {
  if (!global.gc) return null;
  const wire = repeatedHistory();
  const store = {
    load: async () => JSON.parse(wire),
    loadHistoryStamp: async () => ({ revision: 1, eventCount: 601, tailEventId: 'end-249' }),
  };
  const live = [];
  const collect = async () => {
    await new Promise(setImmediate);
    global.gc();
    return process.memoryUsage().heapUsed;
  };
  const before = await collect();
  for (let i = 0; i < 3; i++) {
    const session = new FairnessCoordinator({ store });
    const view = await session.getState({ deferDrawDetails: true });
    assert.equal(view.participants.length, 100);
    assert.equal(
      view.participants.reduce((sum, p) => sum + p.actualWins, 0),
      250
    );
    live.push(session);
  }
  const bytes = (await collect()) - before;
  await Promise.all(live.map((session) => session.dispose?.()));
  return Math.round(bytes / live.length);
}

// Exercise the entire claim boundary, including the second read under
// ownership. The fake IDB implementation includes structured cloning and
// transactions. It does not measure a particular browser's disk throughput.
async function lifecycle(indexed) {
  const samples = { warmPrecomputeMs: [], readStateMs: [], claimMs: [], confirmMs: [] };
  const previous = globalThis.indexedDB;
  try {
    for (let pass = 0; pass < 11; pass++) {
      if (indexed) globalThis.indexedDB = new IDBFactory();
      const store = indexed ? new IndexedDbFairnessStore() : new InMemoryFairnessStore();
      const { session, request } = await createSession(store);
      const sample = async (key, task) => {
        const start = performance.now();
        const result = await task();
        if (pass >= 2) samples[key].push(performance.now() - start);
        return result;
      };
      try {
        const original = await session.precompute(request);
        const warmed = await sample('warmPrecomputeMs', () => session.precompute(request));
        assert.ok(original.reservationId);
        assert.equal(warmed.reservationId, original.reservationId);
        const state = await sample('readStateMs', () => session.getState({ deferDrawDetails: true }));
        assert.equal(state.participants.length, size);
        const draw = await sample('claimMs', () =>
          session.prepareDraw(request, session.beginStart(), { includeEvent: false })
        );
        assert.equal(draw.reservationId, original.reservationId);
        const result = await sample('confirmMs', () => session.confirmDraw(draw.drawId, [0], draw.operationToken));
        assert.equal(result.confirmed, true);
        assert.equal((await store.loadReservations()).length, 0);
      } finally {
        await session.dispose?.();
        store.close?.();
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previous;
  }
  return Object.fromEntries(
    Object.entries(samples).map(([key, values]) => [key, Number(values.sort((a, b) => a - b)[4].toFixed(4))])
  );
}

async function decodeRoster() {
  const { session, request } = await createSession();
  try {
    const draw = await session.prepareUnconstrainedDraw(request);
    const event = draw.event;
    assert.equal(event.entries.length, size);
    return await measure(() => batch(30, () => validateFairnessEvent(event).entries.length));
  } finally {
    await session.dispose?.();
  }
}

async function benchmark() {
  const measurements = {
    node: process.version,
    entries: size,
    policyThreeMembersMs: await measure(() =>
      batch(150, () => evaluateStrictBalanceEntries(groups).eligibleEntryIds.length)
    ),
    mapEntryIdsMs: await measure(() => batch(200, (seed) => mapMarbleIdsToEntries(seed, rows).size)),
    project10001EventsMs: await measure(() => batch(15, () => projectFairnessEvents(history).participants.length)),
    projectRejoinsMs: await measure(() => batch(2, () => projectFairnessEvents(returningRoster).participants.length)),
    firstPrecomputeMs: await measure(async () => {
      const { session, elapsed } = await prepare();
      await session.dispose?.();
      return elapsed;
    }),
    retainedBytesPerPreparedSession: await retained(),
    retainedHistoryBytes100x250: await retainedHistory(),
    memory: await lifecycle(false),
    fakeIndexedDB: await lifecycle(true),
    decodePreparedEventMs: await decodeRoster(),
  };
  console.log(JSON.stringify(measurements, null, 2));
}

benchmark().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
