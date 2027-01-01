const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { StandbyPreparation } = loadTypeScriptModule('src/roulette/standbyPreparation.ts');

function fixture() {
  let scheduled;
  let cancelled = 0;
  let discarded = 0;
  let resolve;
  const preparation = new Promise((done) => {
    resolve = done;
  });
  const diagnostics = [];
  const standby = new StandbyPreparation(
    {
      prepareAuthoritativeStandby: () => preparation,
      discardAuthoritativeStandby() {
        discarded++;
      },
      adoptPreparedAuthoritativeRound: () => ({ layout: true }),
    },
    (name) => diagnostics.push(name),
    (callback) => {
      scheduled = callback;
      return () => {
        cancelled++;
      };
    }
  );
  return {
    standby,
    resolve,
    diagnostics,
    run: () => scheduled(),
    callback: () => scheduled,
    counts: () => ({ cancelled, discarded }),
  };
}

const plan = { key: 'plan', generation: 3, seed: 'seed', reservationId: 'reservation' };
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('standby preparation is scheduled once and becomes ready after completion', async () => {
  const f = fixture();
  f.standby.schedule(plan, 0);
  f.standby.schedule(plan, 0);
  assert.equal(f.diagnostics.filter((name) => name === 'standby.scheduled').length, 1);
  f.run();
  f.resolve({ layout: true });
  await flush();
  assert.equal(f.standby.matchesReady(plan, 0), true);
  assert.equal(f.diagnostics.filter((name) => name === 'start.ready-to-start').length, 1);
});

test('invalidating in-flight standby prevents a late completion becoming ready', async () => {
  const f = fixture();
  f.standby.schedule(plan, 0);
  f.run();
  f.standby.invalidate();
  f.resolve({ layout: true });
  await flush();
  assert.equal(f.standby.matchesReady(plan, 0), false);
  assert.equal(f.counts().discarded, 1);
});

test('starting a scheduled standby immediately cancels its background callback', async () => {
  const f = fixture();
  f.standby.schedule(plan, 0);
  f.standby.startScheduled(plan, 0);
  f.resolve({ layout: true });
  await flush();
  assert.equal(f.counts().cancelled, 1);
  assert.equal(f.standby.matchesReady(plan, 0), true);
});

test('a cancelled callback cannot replace newer scheduled work', async () => {
  const f = fixture();
  f.standby.schedule(plan, 0);
  const oldCallback = f.callback();
  f.standby.invalidate();
  f.standby.schedule({ ...plan, key: 'new' }, 1);
  oldCallback();
  assert.equal(f.diagnostics.includes('standby.start'), false);
  f.run();
  f.resolve({ layout: true });
  await flush();
  assert.equal(f.standby.matchesReady(plan, 0), false);
  assert.equal(f.standby.matchesReady({ ...plan, key: 'new' }, 1), true);
});
