const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { PanelReader } = loadTypeScriptModule('src/app/panelReader.ts');

test('hidden settings never read history, visible synchronous notifications share one read', async () => {
  let reads = 0;
  const shown = [];
  const reader = new PanelReader(
    async () => ++reads,
    (value) => shown.push(value),
    assert.fail
  );
  await reader.refresh();
  assert.equal(reads, 0);
  reader.open();
  await Promise.all(Array.from({ length: 100 }, () => reader.refresh()));
  assert.equal(reads, 1);
  reader.close();
  await reader.refresh();
  assert.deepEqual(shown, [1]);
});

test('a history read superseded by many updates publishes only the newest snapshot, without concurrent reads', async () => {
  const first = Promise.withResolvers();
  let reads = 0;
  const shown = [];
  const reader = new PanelReader(
    () => (++reads === 1 ? first.promise : Promise.resolve('latest')),
    (value) => shown.push(value),
    assert.fail
  );
  reader.open();
  await Promise.resolve();
  const pending = Promise.all(Array.from({ length: 100 }, () => reader.refresh()));
  assert.equal(reads, 1);
  first.resolve('outdated');
  await pending;
  assert.equal(reads, 2);
  assert.deepEqual(shown, ['latest']);
});

test('closing a panel invalidates late results and a failed read can be retried', async () => {
  const delayed = Promise.withResolvers();
  const trace = [];
  let calls = 0;
  const reader = new PanelReader(
    async () => {
      calls++;
      if (calls === 1) return delayed.promise;
      if (calls === 2) throw new Error('unavailable');
      return 'current';
    },
    (value) => trace.push(value),
    (error) => trace.push(error.message)
  );
  const pending = reader.open();
  await Promise.resolve();
  reader.close();
  delayed.resolve('late');
  await pending;
  assert.deepEqual(trace, []);
  await reader.open();
  await reader.refresh();
  assert.deepEqual(trace, ['unavailable', 'current']);
});
