const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { ProgressMap } = load('src/progressMap.ts');
const { warmProgressMap, cancelProgressMapWarmup } = load('src/progressMapWarmup.ts');
const { stages } = load('src/data/maps.ts');

class FakeWorker {
  static instances = [];
  constructor() {
    this.terminated = false;
    FakeWorker.instances.push(this);
  }
  postMessage(stage) {
    this.stage = structuredClone(stage);
  }
  terminate() {
    this.terminated = true;
  }
}

// Run the actual worker entry point with a transferable message endpoint.
let response;
global.self = {
  postMessage(message, transfer) {
    response = structuredClone(message, { transfer });
  },
};
load('src/progressMapWorker.ts');
const workerScope = global.self;
delete global.self;

function complete(worker) {
  response = undefined;
  workerScope.onmessage({ data: worker.stage });
  assert.ok(response.dist instanceof Float32Array);
  worker.onmessage({ data: response });
}

test('worker grids match synchronous grids, deduplicate and do not replace a synchronous winner', () => {
  global.Worker = FakeWorker;
  try {
    for (const original of stages) {
      const stage = structuredClone(original);
      const before = FakeWorker.instances.length;
      warmProgressMap(stage);
      warmProgressMap(stage);
      assert.equal(FakeWorker.instances.length, before + 1);
      const worker = FakeWorker.instances.at(-1);
      complete(worker);
      assert.equal(worker.terminated, true);
      assert.equal(ProgressMap.has(stage), true);
      const warmed = ProgressMap.for(stage);
      const reference = ProgressMap.for(original);
      assert.deepEqual(warmed.toGrid(), reference.toGrid());
      assert.equal(warmed.distanceAt(8.12, 23.4), reference.distanceAt(8.12, 23.4));
      warmProgressMap(stage);
      assert.equal(FakeWorker.instances.length, before + 1);
    }
    const stage = structuredClone(stages[0]);
    warmProgressMap(stage);
    const worker = FakeWorker.instances.at(-1);
    const synchronous = ProgressMap.for(stage);
    complete(worker);
    assert.equal(ProgressMap.for(stage), synchronous);
  } finally {
    cancelProgressMapWarmup();
    delete global.Worker;
  }
});

test('switch, cancellation, invalid response and worker errors leave synchronous fallback available', () => {
  global.Worker = FakeWorker;
  try {
    const first = structuredClone(stages[0]);
    const second = structuredClone(stages[1]);
    warmProgressMap(first);
    const stale = FakeWorker.instances.at(-1);
    const staleHandler = stale.onmessage;
    warmProgressMap(second);
    assert.equal(stale.terminated, true);
    staleHandler({ data: null });
    assert.equal(ProgressMap.has(first), false);
    const current = FakeWorker.instances.at(-1);
    current.onmessage({ data: { cols: 1 } });
    assert.equal(current.terminated, true);
    assert.equal(ProgressMap.has(second), false);
    warmProgressMap(second);
    const failed = FakeWorker.instances.at(-1);
    const error = new Event('error', { cancelable: true });
    failed.onerror(error);
    assert.equal(error.defaultPrevented, true);
    assert.equal(failed.terminated, true);
    warmProgressMap(second);
    const cancelled = FakeWorker.instances.at(-1);
    cancelProgressMapWarmup();
    assert.equal(cancelled.terminated, true);
    assert.equal(ProgressMap.has(second), false);
    assert.ok(ProgressMap.for(second).cols > 0);
    global.Worker = class {
      constructor() {
        throw Error('unavailable');
      }
    };
    warmProgressMap(first);
    assert.ok(ProgressMap.for(first).cols > 0);
  } finally {
    cancelProgressMapWarmup();
    delete global.Worker;
  }
});
