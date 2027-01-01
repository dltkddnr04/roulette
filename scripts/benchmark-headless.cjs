// Exercise the serial Fair fallback through the public production simulator.
// With --baseline the measured draws must stop at the same physical outcome.
const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const { withBuild } = require('./benchmark-page.cjs');

const { values } = parseArgs({
  options: {
    'dist-dir': { type: 'string', default: 'dist' },
    baseline: { type: 'string' },
    profile: { type: 'string', default: 'desktop' },
    count: { type: 'string', default: '10,100,500,1000' },
    runs: { type: 'string', default: '3' },
    advances: { type: 'string', default: '80' },
    'check-reference': { type: 'boolean', default: false },
  },
});

async function measure({ counts, runs, advances }) {
  const game = window.roulette;
  const results = [];
  for (const count of [10, ...counts]) {
    const replay = {
      version: 1,
      rulesetVersion: 2,
      mapIndex: 0,
      seed: 'serial-fair-1',
      participants: [`Marbles*${count}`],
      winnerRange: { start: 0, end: 0 },
      skillsEnabled: true,
    };
    const samples = [];
    for (let run = 0; run < runs; run++) {
      await new Promise(requestAnimationFrame);
      const start = performance.now();
      let last = start;
      let maxGap = 0;
      const sample = () => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
      };
      const probe = setInterval(sample, 4);
      let outcome;
      try {
        const result = await game.simulation.preview(replay, { stepLimit: advances });
        outcome = { steps: result.steps, id: result.winners[0].marbleId };
      } catch (error) {
        if (error.message !== 'Headless simulation did not reach the requested rank') throw error;
        outcome = 'step-limit';
      } finally {
        clearInterval(probe);
        sample();
      }
      samples.push({ maxGap, elapsed: last - start, outcome });
    }
    results.push({ count, samples });
  }
  return results.slice(1);
}

const params = {
  counts: values.count.split(',').map(Number),
  runs: Number(values.runs),
  advances: Number(values.advances),
};
for (const n of [...params.counts, params.runs, params.advances]) assert(Number.isSafeInteger(n) && n > 0);
const median = (values) => Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2));
async function benchmark(directory) {
  const results = await withBuild(directory, values.profile, {}, (page) => page.evaluate(measure, params));
  return results.map(({ count, samples }) => {
    const { outcome } = samples[0];
    for (const sample of samples) assert.deepEqual(sample.outcome, outcome);
    return {
      count,
      outcome,
      elapsedMs: median(samples.map(({ elapsed }) => elapsed)),
      maxTimerGapMs: median(samples.map(({ maxGap }) => maxGap)),
    };
  });
}

// Full public preview of serial-fair-1 on d614887, recorded with both browser
// engines. A repeatable step-limit or the same wrong winner is still a failure.
const reference = new Map([
  [10, { steps: 1576, id: 9 }],
  [100, { steps: 1200, id: 1 }],
  [256, { steps: 1200, id: 4 }],
  [500, { steps: 1224, id: 6 }],
  [1000, { steps: 1184, id: 93 }],
]);

async function main() {
  const baseline = values.baseline ? await benchmark(values.baseline) : undefined;
  const current = await benchmark(values['dist-dir']);
  if (values['check-reference']) {
    for (const { count, outcome } of current) {
      assert.ok(reference.has(count), `No reference draw for ${count} marbles`);
      assert.deepEqual(outcome, reference.get(count), `Unexpected outcome for ${count} marbles`);
    }
  }
  if (baseline)
    assert.deepEqual(
      current.map((row) => row.outcome),
      baseline.map((row) => row.outcome)
    );
  console.log(JSON.stringify({ profile: values.profile, ...params, baseline, current }, null, 2));
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
