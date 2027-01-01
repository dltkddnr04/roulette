// Run this same harness against two checkouts; no network, workers or storage I/O.
const assert = require('node:assert/strict');
const path = require('node:path');

const rootIndex = process.argv.indexOf('--root');
if (rootIndex >= 0) process.chdir(path.resolve(process.argv[rootIndex + 1]));
const { loadTypeScriptModule: load } = require(path.resolve('test/load-typescript.cjs'));
const { stages } = load('src/data/maps.ts');
const { evaluateStrictBalanceEntries, projectFairnessEvents } = load('src/fairness.ts');
const { FairnessCoordinator, mapMarbleIdsToEntries } = load('src/fairnessCoordinator.ts');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');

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

async function createSession() {
  let counter = 0;
  const session = new FairnessCoordinator({
    store: new InMemoryFairnessStore(),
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
  for (const session of live) session.dispose?.();
  return Math.round(used / live.length);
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
    firstPrecomputeMs: await measure(async () => {
      const { session, elapsed } = await prepare();
      session.dispose?.();
      return elapsed;
    }),
    retainedBytesPerPreparedSession: await retained(),
  };
  console.log(JSON.stringify(measurements, null, 2));
}

benchmark().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
