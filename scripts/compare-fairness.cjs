// Compare public Fairness behavior against an archived checkout.
// Usage: node scripts/compare-fairness.cjs --root /path/to/baseline
const assert = require('node:assert/strict');
const path = require('node:path');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { loadTypeScriptModule: load } = require('../test/load-typescript.cjs');

const at = process.argv.indexOf('--root');
if (at < 0 || !process.argv[at + 1]) throw new Error('Pass --root /path/to/baseline');
const roots = [path.resolve(process.argv[at + 1]), path.resolve(__dirname, '..')];
const versions = roots.map((root) => ({
  fair: load(path.join(root, 'src/fairness.ts')),
  coordinator: load(path.join(root, 'src/fairnessCoordinator.ts')),
  store: load(path.join(root, 'src/fairnessStore.ts')),
  headless: load(path.join(root, 'src/headlessSimulation.ts')),
}));

function random(seed) {
  let state = seed >>> 0;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * limit);
  };
}

function physicalOrder(seed, total) {
  let hash = typeof seed === 'number' ? Math.trunc(seed) : 0x811c9dc5;
  if (typeof seed === 'string') {
    for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 0x01000193);
  }
  let state = hash >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let v = Math.imul(state ^ (state >>> 15), state | 1);
    v ^= v + Math.imul(v ^ (v >>> 7), v | 61);
    return ((v ^ (v >>> 14)) >>> 0) / 0x100000000;
  };
  const order = Array.from({ length: total }, (_, i) => i);
  for (let i = total - 1; i >= 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

function comparePolicies() {
  const rand = random(73418);
  for (let n = 0; n < 3000; n++) {
    const entries = Array.from({ length: 1 + rand(12) }, (_, i) => ({
      id: `entry-${i}`,
      members: Array.from({ length: 1 + rand(7) }, (_, j) => ({
        id: `p-${i}-${j}`,
        active: rand(5) !== 0,
        excluded: rand(5) === 0,
        effectiveBalance: rand(100),
      })),
    }));
    const people = entries.flatMap((entry) => entry.members);
    for (const method of ['evaluateStrictBalance', 'evaluateStrictBalanceEntries']) {
      const argument = method === 'evaluateStrictBalance' ? people : entries;
      assert.deepEqual(versions[0].fair[method](argument), versions[1].fair[method](argument), `${method} case ${n}`);
    }
    const counts = [1 + rand(5), 1 + rand(5), 1 + rand(5)];
    const seed = [`seed-${n}`, `🟢구슬-${n}`, -n - 0.75, 2 ** 32 + n][n % 4];
    const rows = counts.map((count, i) => ({ label: `entry-${i}`, count }));
    const independent = physicalOrder(
      seed,
      counts.reduce((sum, value) => sum + value, 0)
    );
    const owners = rows.flatMap(({ label, count }) => Array.from({ length: count }, () => [independent.pop(), label]));
    for (const version of versions) {
      assert.deepEqual([...version.headless.mapMarbleIdsToLabels(seed, rows)], owners, `physical mapping case ${n}`);
    }
  }
}

function stateView(state) {
  return {
    enabled: state.enabled,
    participants: state.participants.map(({ id: _id, ...p }) => p),
    currentEpoch: state.currentEpoch
      ? {
          startedAt: undefined,
          minimumEffectiveBalance: state.currentEpoch.minimumEffectiveBalance,
          participantIds: state.currentEpoch.participantIds.length,
        }
      : null,
    draws: state.recentDraws.map((d) => ({
      status: d.status,
      seed: d.seed,
      entries: d.entries.map((e) => ({
        displayName: e.displayName,
        count: e.count,
        weight: e.weight,
        marbleIds: e.marbleIds,
      })),
      winners: d.winners.map((w) => ({ name: w.entryDisplayName, marbleId: w.marbleId })),
    })),
  };
}

async function runScenario(version, caseNumber, parallel) {
  let id = 0;
  let time = 0;
  let candidate = 0;
  const commits = [];
  const runner = async (request) => {
    if (caseNumber % 4 === 3 && request.seed === 'candidate-0') throw new Error('Synthetic simulation failure');
    const total = request.totalCount;
    // Deterministic surrogate physics: same finish permutation for each seed.
    const order = physicalOrder(`finish:${request.seed}`, total);
    return order.slice(0, request.targetRank + 1);
  };
  const workerPool = parallel
    ? {
        concurrency: 3,
        async run(request) {
          // Later attempts can resolve before earlier ones.
          const delay = 3 - (Number(String(request.seed).split('-').at(-1)) % 3);
          for (let i = 0; i < delay; i++) await Promise.resolve();
          return runner(request);
        },
      }
    : undefined;
  const store = new version.store.InMemoryFairnessStore();
  const c = new version.coordinator.FairnessCoordinator({
    store,
    createId: (prefix) => `${prefix}-${++id}`,
    now: () => ++time,
    createCandidateSeed: () => `candidate-${candidate++}`,
    headlessRunner: runner,
    workerPool,
    onDiagnostic: (d) => {
      if (d.phase === 'search.attempt.commit') commits.push([d.details.attempt, d.details.seed, d.details.eligible]);
    },
  });
  const stage = {
    title: 'comparison',
    finish: { y: 20 },
    camera: { zoomTriggerY: 10 },
    spawn: { origin: { x: 10, y: 1 }, maxColumns: 10, columnSpacing: 0.6, rowSpacing: 1, maxUnshiftedRows: 5 },
    entities: [],
  };
  const configurations = [
    ['A+B*2', 'C/2*3', 'D/3', 'E+F/4*2'],
    ['Alpha*4', 'Beta+Gamma/2', 'Delta/3*2'],
    ['A', 'B*3', 'C+D+E/2*2'],
    ['Team\\+One+Member*3', 'Solo/2*2', 'Other/3'],
  ];
  const inputs = configurations[caseNumber % configurations.length];
  const request = (seed, range) => ({
    stage,
    mapIndex: 0,
    participantInputs: inputs,
    winnerRange: { start: range, end: range },
    skillsEnabled: caseNumber % 2 === 0,
    currentSeed: seed,
  });
  try {
    c.setCurrentParticipantInputs(inputs);
    await c.setEnabled(true);
    const states = [stateView(await c.getState())];
    for (let step = 0; step < 3; step++) {
      const ordinary = await c.prepareUnconstrainedDraw(request(`ordinary-${step}`, step % 2));
      const entry = ordinary.event.entries[(caseNumber + step) % ordinary.event.entries.length];
      const confirmed = await c.confirmDraw(ordinary.drawId, [entry.marbleIds[0]], null);
      assert.equal(confirmed.confirmed, true);
      if (step === 1 && caseNumber % 2 === 0) await c.voidDraw(ordinary.drawId);
      states.push(stateView(await c.getState()));
    }
    const roster = (await c.getState()).participants;
    if (caseNumber % 3 === 0) await c.setParticipantExcluded(roster[0].id, true);
    if (caseNumber % 3 === 1) await c.setParticipantActive(roster[0].id, false);
    states.push(stateView(await c.getState()));
    const before = await c.getState();
    const eligible = version.fair.evaluateStrictBalanceEntries(
      before.recentDraws[0].entries.map((entry) => ({
        id: entry.entryId,
        members: entry.memberIds.map((id) => before.participants.find((p) => p.id === id)),
      }))
    );
    const rank = caseNumber % 3;
    const token = c.beginStart();
    const prepared = await c.prepareDraw(request('requested', rank), token);
    const selected = {
      seed: prepared.seed,
      expectedWinnerEntryIds: prepared.expectedWinnerEntryIds,
      expectedWinnerParticipantIds: prepared.expectedWinnerParticipantIds,
      expectedWinnerMarbleIds: prepared.expectedWinnerMarbleIds,
      entries: prepared.event.entries.map(({ entryId, displayName, memberIds, count, marbleIds }) => ({
        entryId,
        displayName,
        memberIds,
        count,
        marbleIds,
      })),
    };
    // Check the selected result against the independent physical permutation.
    const total = prepared.event.entries.reduce((sum, entry) => sum + entry.count, 0);
    const order = physicalOrder(prepared.seed, total);
    const owners = new Map();
    for (const entry of prepared.event.entries) {
      for (const marble of entry.marbleIds) {
        assert.equal(marble, order.pop(), `physical assignment scenario ${caseNumber}`);
        owners.set(marble, entry.entryId);
      }
    }
    const winner = physicalOrder(`finish:${prepared.seed}`, total)[rank];
    if (prepared.expectedWinnerEntryIds) {
      assert.deepEqual(prepared.expectedWinnerEntryIds, [owners.get(winner)]);
      assert.deepEqual(prepared.expectedWinnerMarbleIds, [winner]);
      assert.ok(eligible.eligibleEntryIds.includes(owners.get(winner)));
    }
    const confirmed = await c.confirmDraw(prepared.drawId, [winner], token);
    assert.equal(confirmed.confirmed, true);
    const events = await store.load();
    // Replay each produced history through both versions, including the newly
    // confirmed draw. Also compare the incremental and batched projections.
    const replays = versions.map((v) => v.fair.projectFairnessEvents(events));
    assert.deepEqual(replays[0], replays[1], `cross-version replay scenario ${caseNumber}`);
    for (const v of versions) {
      const incremental = v.fair.projectFairnessEvents([]);
      for (const event of events) v.fair.applyFairnessEvent(incremental, event);
      assert.deepEqual(incremental, replays[0], `incremental replay scenario ${caseNumber}`);
      const batch = v.fair.projectFairnessEvents([]);
      for (let i = 0; i < events.length; i += 7) v.fair.applyFairnessEvents(batch, events.slice(i, i + 7));
      assert.deepEqual(batch, replays[0], `batch replay scenario ${caseNumber}`);
    }
    states.push(stateView(await c.getState()));
    return {
      states,
      selected,
      commits,
      eligible,
      actualWinnerEligible: eligible.eligibleEntryIds.includes(owners.get(winner)),
    };
  } finally {
    await c.dispose?.();
  }
}

// Both snapshots of the application open the same v3 database. This
// exercises a rolling upgrade and a rollback, including a crashed owner.
async function compareStoredHistory(writer, reader, interrupted) {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  let nonce = 0;
  let simulations = 0;
  const request = {
    stage: load(path.join(roots[1], 'src/data/maps.ts')).stages[0],
    mapIndex: 0,
    participantInputs: ['A', 'B+C*2', 'D'],
    winnerRange: { start: 1, end: 1 },
    skillsEnabled: false,
    currentSeed: 'before-reload',
  };
  const options = {
    now: () => ++nonce,
    createId: (prefix) => `${prefix}-${++nonce}`,
    createCandidateSeed: () => `candidate-${++nonce}`,
    headlessRunner: async ({ seed, totalCount }) => {
      simulations++;
      return physicalOrder(`finish:${seed}`, totalCount).slice(0, 2);
    },
  };
  const source = new writer.store.IndexedDbFairnessStore();
  const target = new reader.store.IndexedDbFairnessStore();
  const owner = new writer.coordinator.FairnessCoordinator({ ...options, store: source });
  const peer = new reader.coordinator.FairnessCoordinator({ ...options, store: target });
  try {
    owner.setCurrentParticipantInputs(request.participantInputs);
    await owner.setEnabled(true);
    await owner.setParticipantExcluded((await owner.getState()).participants[0].id, true);
    const plan = await owner.precompute(request);
    const [record] = await source.loadReservations();
    assert.equal(plan.reservationId, record.reservationId);
    assert.ok(record.winnerMarbleIds.length >= 2);
    const beforeReload = simulations;
    if (interrupted) assert.equal(await source.claimReservation(record.reservationId, record), 'claimed');
    peer.setCurrentParticipantInputs(request.participantInputs);
    await peer.setEnabled(true);
    if (!interrupted) {
      const draw = await peer.prepareDraw(request, peer.beginStart());
      assert.equal(draw.seed, plan.seed);
      assert.equal(draw.reservationId, record.reservationId);
      assert.deepEqual(draw.expectedWinnerMarbleIds, [record.winnerMarbleIds[1]]);
      assert.ok((await peer.confirmDraw(draw.drawId, draw.expectedWinnerMarbleIds, draw.operationToken)).confirmed);
    }
    assert.equal(simulations, beforeReload);
    assert.deepEqual(await target.loadReservations(), []);
    const events = await source.load();
    assert.equal(events.at(-1).type, interrupted ? 'drawCancelled' : 'drawConfirmed');
    assert.deepEqual(events, await target.load());
    assert.deepEqual(await source.loadHistoryStamp(), await target.loadHistoryStamp());
    assert.deepEqual(writer.fair.projectFairnessEvents(events), reader.fair.projectFairnessEvents(events));
    await source.appendMany(
      Array.from({ length: 257 }, (_, i) => ({
        version: 2,
        type: 'epochStarted',
        epochId: `epoch-new-${i}`,
        eventId: `event-new-${i}`,
        timestamp: ++nonce,
      })),
      'other'
    );
    assert.deepEqual(await target.load('other'), await source.load('other'));
    assert.deepEqual(await target.load(), events);
  } finally {
    await owner.dispose?.();
    await peer.dispose?.();
    source.close?.();
    target.close?.();
  }
}

async function main() {
  comparePolicies();
  for (const interrupted of [false, true]) {
    await compareStoredHistory(versions[0], versions[1], interrupted);
    await compareStoredHistory(versions[1], versions[0], interrupted);
  }
  console.log('Matched IndexedDB history, claims, interruption recovery and prepared seeds in both directions.');
  let correctedFastPaths = 0;
  for (let n = 0; n < 16; n++) {
    const serial = [];
    for (const version of versions) serial.push(await runScenario(version, n, false));
    compareScenario(serial[0], serial[1], n);
    if (serial[0].selected.expectedWinnerEntryIds === null && serial[1].selected.expectedWinnerEntryIds !== null)
      correctedFastPaths++;
    const parallel = [];
    for (const version of versions) parallel.push(await runScenario(version, n, true));
    compareScenario(parallel[0], parallel[1], n);
    assert.deepEqual(serial[0].commits, parallel[0].commits, `ordered commits scenario ${n}`);
    assert.deepEqual(serial[1].commits, parallel[1].commits, `candidate ordered commits scenario ${n}`);
    assert.deepEqual(serial[0].selected, parallel[0].selected, `serial/parallel scenario ${n}`);
    assert.deepEqual(serial[1].selected, parallel[1].selected, `candidate serial/parallel scenario ${n}`);
  }
  console.log(
    `Matched 3,000 policy/mapping cases and 16 serial + 16 parallel coordinator scenarios (${correctedFastPaths} corrected inactive-entry fast paths).`
  );
}

function compareScenario(before, after, n) {
  assert.equal(after.actualWinnerEligible, true, `candidate winner eligibility scenario ${n}`);
  const corrected = before.selected.expectedWinnerEntryIds === null && after.selected.expectedWinnerEntryIds !== null;
  assert.deepEqual(
    corrected ? before.states.slice(0, -1) : before.states,
    corrected ? after.states.slice(0, -1) : after.states,
    `history scenario ${n}`
  );
  assert.deepEqual(before.eligible, after.eligible, `eligibility scenario ${n}`);
  if (corrected) {
    // The old fast path ignored inactive entries that still had physical marbles.
    assert.ok(before.eligible.eligibleEntryIds.length < before.selected.entries.length);
    assert.ok(before.eligible.activeEntryIds.length < before.selected.entries.length);
    assert.equal(before.eligible.eligibleEntryIds.length, before.eligible.activeEntryIds.length);
    assert.ok(after.selected.expectedWinnerEntryIds.every((id) => after.eligible.eligibleEntryIds.includes(id)));
    return;
  }
  assert.equal(before.actualWinnerEligible, true, `baseline winner eligibility scenario ${n}`);
  assert.deepEqual(before.selected, after.selected, `selection scenario ${n}`);
  assert.deepEqual(before.commits, after.commits, `commits scenario ${n}`);
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
