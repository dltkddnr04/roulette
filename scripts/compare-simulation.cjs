// Compare the current simulation against a separate checkout of the baseline.
// Usage: node scripts/compare-simulation.cjs --root /path/to/baseline
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTypeScriptModule: load } = require('../test/load-typescript.cjs');

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
  return value;
}

function callbacks(simulation, events) {
  return {
    onImpact(position) {
      events.push(['impact', simulation.getPhysicsTick(), position]);
    },
    onFinish(marble) {
      events.push(['finish', simulation.getPhysicsTick(), marble]);
    },
    afterStep(tick) {
      return tick % 19 === 0 ? 0.65 : 1;
    },
    onStepComplete() {},
  };
}

async function main() {
  const root = argument('--root');
  if (!root) throw new Error('Usage: node scripts/compare-simulation.cjs --root /path/to/baseline');
  const baseline = path.resolve(root);
  const candidate = path.resolve(argument('--candidate') ?? path.join(__dirname, '..'));
  const seed = argument('--seed') ?? 'cross-baseline-173';
  const count = Number(argument('--count') ?? 12);
  if (!Number.isSafeInteger(count) || count < 2 || count > 1000) throw new Error('--count must be 2 to 1000');
  const first = Math.floor(count / 2);
  const frameLimit = Number(argument('--frames') ?? 4200);
  if (!Number.isSafeInteger(frameLimit) || frameLimit < 1) throw new Error('--frames must be a positive integer');
  const moduleAt = (root, name) => load(path.join(root, 'src', name));
  const old = moduleAt(baseline, 'raceSimulation.ts');
  const current = moduleAt(candidate, 'raceSimulation.ts');
  const oldStages = moduleAt(baseline, 'data/maps.ts').stages;
  const stages = moduleAt(candidate, 'data/maps.ts').stages;
  const { getMarbleSpawnLayout } = moduleAt(candidate, 'utils/marbleSpawn.ts');
  assert.deepEqual(stages, oldStages, 'Stage definitions changed');
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  globalThis.fetch = undefined;
  console.log = () => {};
  let comparisons = 0;
  let races = 0;
  let boundedRaces = 0;
  try {
    for (const ruleset of [1, 2]) {
      for (const [index, stage] of stages.entries()) {
        const a = new old.RaceSimulation(undefined, seed);
        const b = new current.RaceSimulation(undefined, seed);
        const context = `${stage.title}, ruleset ${ruleset}, seed ${seed}`;
        try {
          await a.init();
          await b.init();
          const spawn = getMarbleSpawnLayout(count, stage.spawn).positions;
          for (const [simulation, map] of [
            [a, oldStages[index]],
            [b, stage],
          ]) {
            simulation.loadStage(map);
            simulation.replaceMarbles(
              [
                { name: 'A', count: first, weight: 0.35 },
                { name: 'B', count: count - first, weight: 1.1 },
              ],
              count,
              spawn
            );
            simulation.start(ruleset);
          }
          const eventsA = [];
          const eventsB = [];
          const ca = callbacks(a, eventsA);
          const cb = callbacks(b, eventsB);
          for (let frame = 0; frame < frameLimit && a.getCount() > 0; frame++) {
            if (frame % 3 === 0) {
              a.prepareNextStep();
              b.prepareNextStep();
            }
            assert.equal(a.advance(80, 1, 1, ca), b.advance(80, 1, 1, cb), `${context}, frame ${frame} alpha`);
            assert.equal(a.getPhysicsTick(), b.getPhysicsTick(), `${context}, frame ${frame} tick`);
            assert.equal(a.getCount(), b.getCount(), `${context}, frame ${frame} active count`);
            if (frame % 23 === 0) {
              assert.deepEqual(a.getRenderStates(0.37), b.getRenderStates(0.37), `${context}, frame ${frame} render`);
              assert.deepEqual(eventsA, eventsB, `${context}, frame ${frame} events`);
              comparisons++;
            }
          }
          if (a.getCount() > 0) boundedRaces++;
          assert.deepEqual(eventsA, eventsB, `${context} final events`);
          comparisons++;
          races++;
        } finally {
          a.dispose();
          b.dispose();
        }
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
  console.log(
    `Matched ${races} races (${count} marbles) and ${comparisons} render/event checkpoints against ${baseline} (${boundedRaces} reached the frame limit)`
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
