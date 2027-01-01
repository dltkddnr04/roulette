// Measure an actual constrained search in the built app. Use independent browser
// contexts for each execution mode. No test-only switches in production code.
const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const { withBuild } = require('./benchmark-page.cjs');

const { values } = parseArgs({
  options: {
    'dist-dir': { type: 'string', default: 'dist' },
    profile: { type: 'string', default: 'desktop' },
    runs: { type: 'string', default: '5' },
  },
});

async function measure({ parallel, runs }) {
  const game = window.roulette;
  // Obtain the constructor and map from the built app. Its UI coordinator is
  // never modified. Test inputs are injected via the usual constructor options.
  const Coordinator = game._fairnessCoordinator.constructor;
  const stage = game._roundSession.currentStage;
  const mapIndex = game.getCurrentMap().index;
  const winnerRange = { start: 1, end: 1 };
  const names = (n) => [`Included${n}*4`, 'Excluded*8'];
  const rejected = [];
  const accepted = [];
  for (let n = 0; n < 100 && (rejected.length < 7 || accepted.length < 3); n++) {
    const seed = `constrained-${n}`;
    const { winners } = await game.simulation.preview({
      version: 1,
      rulesetVersion: 2,
      seed,
      mapIndex,
      participants: names(0),
      winnerRange,
      skillsEnabled: true,
    });
    const name = winners[0].name;
    if (name === 'Included0') accepted.push(seed);
    else if (name === 'Excluded') rejected.push(seed);
    else throw new Error(`Unexpected finisher: ${name}`);
  }
  if (rejected.length < 7 || accepted.length < 3) throw new Error('Insufficient search candidates');
  const seeds = [...rejected.slice(0, 7), ...accepted.slice(0, 3)];
  const NativeWorker = window.Worker;
  const active = new Set();
  let jobs = 0;
  window.Worker = parallel
    ? class extends NativeWorker {
        postMessage(message, ...rest) {
          if (message.type === 'run' && message.planId !== undefined) {
            active.add(this);
            jobs++;
          }
          return super.postMessage(message, ...rest);
        }
      }
    : undefined;
  let issued = 0;
  const coordinator = new Coordinator({
    createCandidateSeed: () => {
      if (issued === seeds.length) throw new Error('Search exceeded its candidate window');
      return seeds[issued++];
    },
  });
  const samples = [];
  try {
    coordinator.setCurrentParticipantInputs(names(0));
    await coordinator.setEnabled(true);
    await coordinator.setMode('complete');
    const initial = await coordinator.getState();
    const excluded = initial.participants.find((member) => member.displayName === 'Excluded');
    if (!excluded) throw new Error('No member to exclude');
    await coordinator.setParticipantExcluded(excluded.id, true);
    for (let pass = 0; pass <= runs; pass++) {
      const participantInputs = names(pass);
      coordinator.setCurrentParticipantInputs(participantInputs);
      await coordinator.getState();
      const request = {
        stage,
        mapIndex,
        participantInputs,
        winnerRange,
        skillsEnabled: true,
        currentSeed: 'unused',
      };
      issued = 0;
      jobs = 0;
      active.clear();
      const start = performance.now();
      const plan = await coordinator.precompute(request);
      const elapsed = performance.now() - start;
      if (!plan?.reservationId || plan.seed !== seeds[7]) throw new Error(`Wrong reservation: ${plan?.seed}`);
      if (issued < 8 || (parallel ? jobs < 8 : issued !== 8 || jobs)) throw new Error('Unexpected execution mode');
      if (pass) samples.push({ elapsed, issued, jobs, workers: active.size });
    }
  } finally {
    await coordinator.dispose?.();
    window.Worker = NativeWorker;
  }
  return { seeds, samples };
}

async function main() {
  const runs = Number(values.runs);
  assert.ok(Number.isSafeInteger(runs) && runs > 0 && runs % 2 === 1, 'Use an odd number of runs');
  let candidates;
  const measurements = [];
  for (const parallel of [false, true]) {
    const { seeds, samples } = await withBuild(values['dist-dir'], values.profile, {}, (page) =>
      page.evaluate(measure, { parallel, runs })
    );
    candidates ??= seeds;
    assert.deepEqual(seeds, candidates);
    const elapsed = samples.map((sample) => sample.elapsed).sort((a, b) => a - b);
    measurements.push({
      mode: parallel ? 'worker' : 'serial',
      workers: Math.max(...samples.map((sample) => sample.workers)),
      medianMs: Number(elapsed[Math.floor(runs / 2)].toFixed(2)),
      maxIssued: Math.max(...samples.map((sample) => sample.issued)),
    });
  }
  console.log(JSON.stringify({ profile: values.profile, runs, candidates, selected: candidates[7], measurements }));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
