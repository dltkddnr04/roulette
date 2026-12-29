const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const { withBuild } = require('./benchmark-page.cjs');

const { values } = parseArgs({
  options: {
    'dist-dir': { type: 'string', default: 'dist' },
    baseline: { type: 'string' },
    profile: { type: 'string', default: 'retina' },
    hz: { type: 'string', default: '120' },
    seconds: { type: 'string', default: '8' },
    count: { type: 'string', default: '6,100,1000' },
    map: { type: 'string', default: '0' },
    scale: { type: 'string', default: '0.5' },
    native: { type: 'boolean' },
    headed: { type: 'boolean' },
    trace: { type: 'boolean' },
  },
});

// Native mode uses the browser's rAF clock. Paced mode drives the real update
// and canvas submission at target intervals even on a 60 Hz test host.
// Both use elapsed time and skip missed slots rather than inventing frames.
async function measureInPage({ native, hz, seconds, counts, map, scale, trace }) {
  const game = window.roulette;
  const session = game._roundSession;
  game._scheduleUpdateFrame = () => {};
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const budget = 1000 / hz;
  const rows = [];
  let idleMs = 0;
  const prepare = session.prepareNextStep?.bind(session);
  if (prepare) {
    session.prepareNextStep = (generation) => {
      const before = performance.now();
      prepare(generation);
      idleMs += performance.now() - before;
    };
  }
  const round = (value) => +value.toFixed(2);
  const percentile = (sorted, p) => round(sorted[Math.ceil(sorted.length * p) - 1]);

  for (const count of counts) {
    game.reset();
    game.setMap(map);
    game.setTheme('dark');
    game.setRenderScale(scale);
    game.setSkillsEnabled(true);
    game.setSeed(724461);
    game.setMarbles(
      count === 6 ? ['수박*2', '키위*2', '귤*2'] : Array.from({ length: count }, (_, i) => `P${i}`),
      200000
    );
    // Give startup CSS transitions time to settle before tracing the whole page.
    await new Promise((resolve) => setTimeout(resolve, trace ? 1400 : 150));
    session.loadStage(session.currentStage);
    session.simulation.resetPhysicsTick();
    session.setWinnerRange(0, 0);
    const generation = session.prepareStart();
    if (generation === null || !session.activate(generation)) throw Error('Round did not start');
    game._camera.startFollowingMarbles();
    const costs = [];
    const gaps = [];
    let start, first, next, tick, end, lastDraw;
    await new Promise((resolve, reject) => {
      function frame(ts) {
        try {
          if (start === undefined) {
            start = next = ts;
            // Old builds read Date.now() internally.
            game._lastTime = game._update.length ? ts : Date.now();
          }
          const done = first !== undefined && ts - first >= seconds * 1000;
          if (!native && !done) {
            next += Math.max(1, Math.floor((ts - next) / budget) + 1) * budget;
            setTimeout(() => frame(performance.now()), Math.max(0, Math.round(next - performance.now())));
          }
          const before = performance.now();
          game._update(ts);
          const after = performance.now();
          if (ts - start >= 500) {
            if (first === undefined) {
              if (trace) performance.mark('roulette-frame-start');
              first = ts;
              idleMs = 0;
              tick = session.getPhysicsTick();
            } else {
              costs.push(after - before);
              gaps.push(after - lastDraw);
            }
            lastDraw = after;
          }
          if (done) {
            if (trace) performance.mark('roulette-frame-end');
            end = ts;
            resolve();
          } else if (native) requestAnimationFrame(frame);
        } catch (error) {
          reject(error);
        }
      }
      requestAnimationFrame(frame);
    });
    costs.sort((a, b) => a - b);
    gaps.sort((a, b) => a - b);
    rows.push({
      count,
      frames: costs.length,
      elapsedMs: round(end - first),
      updatesPerSec: round((1000 * costs.length) / (end - first)),
      ticks: session.getPhysicsTick() - tick,
      idleMeanMs: round(idleMs / costs.length),
      totalMeanMs: round((idleMs + costs.reduce((sum, cost) => sum + cost, 0)) / costs.length),
      p50Ms: percentile(costs, 0.5),
      p95Ms: percentile(costs, 0.95),
      p99Ms: percentile(costs, 0.99),
      overBudget: costs.filter((cost) => cost > budget).length,
      p95GapMs: percentile(gaps, 0.95),
      longGaps: gaps.filter((gap) => gap > 1.5 * budget).length,
    });
  }
  return rows;
}

// Aggregate only the compositor timestamps between the page's marks. A swap
// can include unrelated UI and says nothing about physical panel scanout.
async function measure(page, options) {
  if (!options.trace) return page.evaluate(measureInPage, options);
  const cdp = await page.context().newCDPSession(page);
  const starts = [];
  const ends = [];
  const swaps = [];
  cdp.on('Tracing.dataCollected', ({ value }) => {
    for (const { name, ts, ph } of value) {
      if (name === 'Display::DrawAndSwap' && ph === 'X') swaps.push(ts);
      else if (name === 'roulette-frame-start') starts.push(ts);
      else if (name === 'roulette-frame-end') ends.push(ts);
    }
  });
  const complete = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.start', { categories: 'blink.user_timing,viz', transferMode: 'ReportEvents' });
  const rows = await page.evaluate(measureInPage, options);
  await cdp.send('Tracing.end');
  await complete;
  await cdp.detach();
  assert.equal(starts.length, rows.length, 'Missing trace start marks');
  assert.equal(ends.length, rows.length, 'Missing trace end marks');
  assert.ok(swaps.length, 'No compositor swaps in this Chromium trace');
  for (const times of [starts, ends, swaps]) times.sort((a, b) => a - b);
  for (const [i, row] of rows.entries()) {
    const times = swaps.filter((t) => t >= starts[i] && t < ends[i]);
    const gaps = times.slice(1).map((t, index) => (t - times[index]) / 1000);
    row.swapsPerSec = +((times.length * 1e6) / (ends[i] - starts[i])).toFixed(2);
    row.longSwapGaps = gaps.filter((ms) => ms > 1500 / options.hz).length;
  }
  return rows;
}

async function main() {
  const native = values.native || values.headed || false;
  const hz = Number(values.hz);
  const seconds = Number(values.seconds);
  const map = Number(values.map);
  const scale = Number(values.scale);
  const counts = values.count.split(',').map(Number);
  assert.ok(Number.isFinite(hz) && hz > 0 && Number.isFinite(1000 / hz), 'Choose a positive frame rate');
  assert.ok(Number.isFinite(seconds) && seconds >= 1, 'Measure at least one second');
  assert.ok(Number.isInteger(map) && map >= 0 && map < 4, 'Choose a map from 0 to 3');
  assert.ok(scale === 0.5 || scale === 1, 'Choose scale 0.5 or 1');
  assert.ok(
    counts.every((n) => Number.isInteger(n) && n >= 1 && n <= 1000),
    'Choose 1–1000 marbles'
  );
  const launch = { headless: !values.headed };
  if (values.profile !== 'mobile') {
    launch.channel = 'chromium';
    if (!native) launch.args = ['--disable-frame-rate-limit', '--disable-gpu-vsync'];
  }
  const trace = values.trace ?? false;
  assert.ok(!trace || values.profile !== 'mobile', 'Chromium tracing needs the desktop or retina profile');
  const options = { native, hz, seconds, counts, map, scale, trace };
  console.log(native ? 'Native rAF' : 'Paced callbacks', values.profile, options);
  console.log('Percentiles cover update through canvas submission. totalMeanMs also includes idle physics.');
  console.log('Gaps over 1.5 frame periods count as long. Display presentation is not measured.');
  if (trace) console.log('Chromium swaps include the whole page. Tracing can add overhead.');
  for (const directory of [values.baseline, values['dist-dir']].filter(Boolean)) {
    const rows = await withBuild(directory, values.profile, launch, (page) => measure(page, options));
    console.log(directory);
    console.table(rows);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
