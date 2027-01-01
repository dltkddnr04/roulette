const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');

const { stages } = load('src/data/maps.ts');
const { evaluateStrictBalanceEntries } = load('src/fairness.ts');
const { FairnessCoordinator, mapMarbleIdsToEntries } = load('src/fairnessCoordinator.ts');
const { InMemoryFairnessStore } = load('src/fairnessStore.ts');
const { createSeededRandom } = load('src/utils/random.ts');
const { shuffle } = load('src/utils/utils.ts');

// A deliberately simple oracle. Keep multiplicity out of team scoring and
// compare fractions exactly even if their cross-products exceed 2^53.
function referenceEligibility(rows) {
  const activeEntryIds = [];
  const ineligibleEntryIds = [];
  const scored = [];
  for (const { id, members } of rows) {
    if (!members.some((member) => member.active)) continue;
    activeEntryIds.push(id);
    const included = members.filter((member) => member.active && !member.excluded);
    if (!included.length) ineligibleEntryIds.push(id);
    else
      scored.push({
        id,
        sum: included.reduce((sum, member) => sum + BigInt(member.effectiveBalance), 0n),
        count: BigInt(included.length),
      });
  }
  const eligibleEntryIds = scored
    .filter((a) => scored.every((b) => a.sum * b.count <= b.sum * a.count))
    .map((a) => a.id);
  return { eligibleEntryIds, activeEntryIds, ineligibleEntryIds };
}

test('group eligibility agrees with an independent exact average, in physical entry order', () => {
  const random = createSeededRandom('balances');
  const int = (n) => Math.floor(random.next() * n);
  for (let trial = 0; trial < 512; ++trial) {
    const rows = Array.from({ length: int(20) }, (_, i) => ({
      id: String(i),
      members: Array.from({ length: int(10) }, (_, j) => ({
        id: `${i}/${j}`,
        active: int(3) > 0,
        excluded: int(4) === 0,
        effectiveBalance: (trial % 2 ? 0 : 900000000000000) + int(12),
      })),
    }));
    assert.deepEqual(evaluateStrictBalanceEntries(rows), referenceEligibility(rows), `trial ${trial}`);
  }
});

test('entry assignment matches the simulation shuffle including the order of multiple marbles', () => {
  for (const seed of ['', '여러 구슬', -1, 0, 4294967297, ...Array.from({ length: 48 }, (_, i) => `seed-${i}`)]) {
    const rows = Array.from({ length: 32 }, (_, i) => ({ entryId: String(i), count: 1 + (i % 5) }));
    const labels = rows.flatMap(({ entryId, count }) => Array(count).fill(entryId));
    const ids = shuffle(
      labels.map((_, i) => i),
      createSeededRandom(seed)
    );
    const expected = labels.map((label) => [ids.pop(), label]);
    assert.deepEqual(Array.from(mapMarbleIdsToEntries(seed, rows)), expected);
  }
});

const request = {
  stage: stages[0],
  mapIndex: 0,
  participantInputs: ['A*2', 'B+C', 'D'],
  winnerRange: { start: 1, end: 1 },
  skillsEnabled: false,
  currentSeed: 'current',
};
const entries = [
  { entryId: 'entry-0', count: 2 },
  { entryId: 'entry-1', count: 1 },
  { entryId: 'entry-2', count: 1 },
];

function finish(seed, winner) {
  const assignment = mapMarbleIdsToEntries(seed, entries);
  const winners = Array.from(assignment.keys()).filter((id) => assignment.get(id) === `entry-${winner}`);
  return [Array.from(assignment.keys()).find((id) => id !== winners[0]), winners[0]];
}

async function preparedSession(options = {}) {
  let id = 0;
  let candidate = 0;
  const store = new InMemoryFairnessStore();
  const coordinator = new FairnessCoordinator({
    store,
    createId: (prefix) => `${prefix}-${++id}`,
    now: () => id,
    createCandidateSeed: () => ++candidate,
    ...options,
  });
  coordinator.setCurrentParticipantInputs(request.participantInputs);
  await coordinator.setEnabled(true);
  const first = await coordinator.prepareUnconstrainedDraw(request);
  assert.equal(
    (await coordinator.confirmDraw(first.drawId, [first.event.entries[0].marbleIds[0]], null)).confirmed,
    true
  );
  return { coordinator, store };
}

test('serial, reversed completion and failed worker plans produce one identical reserved draw at rank two', async () => {
  const drafts = [];
  for (const mode of ['serial', 'reversed', 'failed']) {
    const simulate = (seed) => finish(seed, seed < 3 ? 0 : seed === 3 ? 1 : 2);
    const workerPool =
      mode === 'serial'
        ? undefined
        : {
            concurrency: 4,
            async configurePlan(plan) {
              return plan.planId;
            },
            async runPlan(_id, seed, { attemptIndex }) {
              assert.equal(attemptIndex, seed - 1);
              if (mode === 'failed' && seed === 2) {
                throw Object.assign(new Error('pool unavailable'), { name: 'WorkerPoolUnavailableError' });
              }
              if (seed === 1) await new Promise((resolve) => setTimeout(resolve, 4));
              return simulate(seed);
            },
          };
    const { coordinator, store } = await preparedSession({
      workerPool,
      headlessRunner: async ({ seed }) => simulate(seed),
    });
    const plan = await coordinator.precompute(request);
    assert.equal(plan.seed, 3);
    assert.deepEqual(await coordinator.precompute(request), plan);
    const prepared = await coordinator.prepareDraw(request, coordinator.beginStart());
    assert.equal(prepared.seed, 3);
    assert.deepEqual(prepared.expectedWinnerEntryIds, ['entry-1']);
    assert.deepEqual(prepared.expectedWinnerMarbleIds, [simulate(3)[1]]);
    assert.equal(prepared.expectedWinnerParticipantIds, null);
    drafts.push(JSON.parse(JSON.stringify(prepared.event)));
    assert.equal(
      (
        await coordinator.confirmDraw(
          prepared.drawId,
          prepared.expectedWinnerMarbleIds,
          prepared.operationToken,
          prepared.expectedWinnerParticipantIds,
          prepared.expectedWinnerMarbleIds,
          prepared.expectedWinnerEntryIds
        )
      ).confirmed,
      true
    );
    const restored = new FairnessCoordinator({ store });
    const state = await restored.getState();
    assert.equal(state.recentDraws.filter(({ status }) => status === 'confirmed').length, 2);
    assert.deepEqual(
      state.participants.map((p) => p.effectiveBalance),
      [1, 1, 1, 0]
    );
    coordinator.dispose?.();
    restored.dispose?.();
  }
  assert.deepEqual(drafts[0], drafts[1]);
  assert.deepEqual(drafts[0], drafts[2]);
});

test('strict balance distinguishes unequal team averages past the safe sum limit', () => {
  const top = Number.MAX_SAFE_INTEGER;
  const rows = [[top, top - 1], [top - 1, top - 1], [top - 1]].map((values, index) => ({
    id: String(index),
    members: values.map((effectiveBalance, j) => ({ id: String(j), effectiveBalance, active: true, excluded: false })),
  }));
  assert.deepEqual(evaluateStrictBalanceEntries(rows), referenceEligibility(rows));
});
