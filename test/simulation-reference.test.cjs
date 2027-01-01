const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { RaceSimulation } = load('src/raceSimulation.ts');
const { stages } = load('src/data/maps.ts');
const { getMarbleSpawnLayout } = load('src/utils/marbleSpawn.ts');
const seed = 'cross-baseline-173';
const participants = [
  { name: 'A', count: 6, weight: 0.35 },
  { name: 'B', count: 6, weight: 1.1 },
];

async function finishes(stage, ruleset, rows = participants, key = seed, limit = Infinity) {
  const count = rows.reduce((sum, row) => sum + row.count, 0);
  const simulation = new RaceSimulation(undefined, key);
  const finish = [];
  try {
    await simulation.init();
    simulation.loadStage(stage);
    simulation.setSkillsEnabled(true);
    simulation.replaceMarbles(rows, count, getMarbleSpawnLayout(count, stage.spawn).positions);
    simulation.start(ruleset);
    const callbacks = {
      onImpact() {},
      onFinish(marble) {
        finish.push([simulation.getPhysicsTick(), marble.id, marble.name]);
      },
      afterStep(tick) {
        return tick % 19 === 0 ? 0.65 : 1;
      },
      onStepComplete() {},
    };
    for (let frame = 0; frame < 4200 && simulation.getCount() > 0 && finish.length < limit; frame++) {
      if (frame % 3 === 0) simulation.prepareNextStep();
      simulation.advance(80, 1, 1, callbacks);
    }
    return finish.slice(0, limit);
  } finally {
    simulation.dispose();
  }
}

// Captured from d614887 before changing Box2D ownership or stepping.
// Each row is the exact fixed tick, physical marble ID and participant.
// The first three maps have identical results under both contact rules.
const baseline = [
  {
    title: 'Wheel of fortune',
    v1: [
      [1188, 0, 'B'],
      [1569, 1, 'B'],
      [1702, 2, 'B'],
      [1778, 10, 'A'],
      [2526, 9, 'B'],
      [3317, 5, 'B'],
      [3336, 3, 'A'],
      [3516, 6, 'A'],
      [3914, 8, 'B'],
      [4130, 4, 'A'],
      [4394, 7, 'A'],
      [4417, 11, 'A'],
    ],
  },
  {
    title: 'BubblePop',
    v1: [
      [1751, 9, 'B'],
      [1770, 8, 'B'],
      [1875, 3, 'A'],
      [1950, 1, 'B'],
      [2033, 2, 'B'],
      [2092, 4, 'A'],
      [2107, 7, 'A'],
      [2260, 0, 'B'],
      [2463, 11, 'A'],
      [2585, 10, 'A'],
      [2754, 6, 'A'],
      [2768, 5, 'B'],
    ],
  },
  {
    title: 'Pot of greed',
    v1: [
      [636, 4, 'A'],
      [720, 8, 'B'],
      [747, 7, 'A'],
      [967, 2, 'B'],
      [1041, 10, 'A'],
      [3329, 3, 'A'],
      [3576, 1, 'B'],
      [5335, 6, 'A'],
      [5373, 11, 'A'],
      [9366, 0, 'B'],
      [10567, 9, 'B'],
      [14178, 5, 'B'],
    ],
  },
  {
    title: 'Yoru ni Kakeru',
    v1: [
      [3245, 1, 'B'],
      [3254, 0, 'B'],
      [3318, 8, 'B'],
      [3417, 4, 'A'],
      [3471, 10, 'A'],
      [4023, 6, 'A'],
      [4034, 5, 'B'],
      [4135, 3, 'A'],
      [4224, 2, 'B'],
      [4301, 11, 'A'],
      [4500, 9, 'B'],
      [5136, 7, 'A'],
    ],
    v2: [
      [2986, 5, 'B'],
      [3028, 2, 'B'],
      [3220, 1, 'B'],
      [3737, 4, 'A'],
      [3916, 9, 'B'],
      [3983, 6, 'A'],
      [4089, 7, 'A'],
      [4118, 10, 'A'],
      [4193, 3, 'A'],
      [5114, 11, 'A'],
      [5721, 0, 'B'],
      [6018, 8, 'B'],
    ],
  },
];

function useLocalWasm(t) {
  const fetch = globalThis.fetch;
  const log = console.log;
  globalThis.fetch = undefined;
  console.log = () => {};
  t.after(() => {
    globalThis.fetch = fetch;
    console.log = log;
  });
}

test('all maps keep their baseline finish order, identities and ticks under both rulesets', async (t) => {
  useLocalWasm(t);
  for (const [index, { title, v1, v2 }] of baseline.entries()) {
    const stage = stages[index];
    assert.equal(stage.title, title);
    assert.deepEqual(await finishes(stage, 1), v1, `${title} original contacts`);
    assert.deepEqual(await finishes(stage, 2), v2 ?? v1, `${title} current contacts`);
  }
});

// A disabled body definition changes the broad-phase tree even though all
// bodies have identical positions when enabled. The 12-marble sample above
// does not detect it. These first eight finishers were recorded on d614887.
test('dense spawns preserve the fixture registration order before activation', async (t) => {
  useLocalWasm(t);
  const rows = [
    { name: 'A', count: 41, weight: 0.35 },
    { name: 'B', count: 42, weight: 1.1 },
  ];
  const prefix = [
    [908, 20],
    [1002, 16],
    [1141, 11],
    [1150, 9],
    [1173, 13],
    [1469, 29],
    [1491, 51],
    [1665, 7],
  ];
  for (const ruleset of [1, 2]) {
    const finish = await finishes(stages[0], ruleset, rows, 'varied-spawn-83', prefix.length);
    assert.deepEqual(
      finish.map(([tick, id]) => [tick, id]),
      prefix
    );
  }
});
