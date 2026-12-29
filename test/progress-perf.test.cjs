const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');

const { ProgressMap } = load('src/progressMap.ts');
const { RaceStandings } = load('src/raceStandings.ts');
const { stages } = load('src/data/maps.ts');

function randomSource() {
  let seed = 42;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function digest(array) {
  return createHash('sha256')
    .update(Buffer.from(array.buffer, array.byteOffset, array.byteLength))
    .digest('hex');
}

// Float32 grids and Float64 query results from the original implementation.
const expected = [
  [
    'd4d24826ebe8662a4eab05e8a354ac0971c8aba7ddecd64a02e727b149ca82cd',
    '0243527d31ed7e2fcb9ea5342b3a49f60e0fc6080c170e05667ff99280252463',
  ],
  [
    '551d7ecc77508369fae143925df6ee4172e6c0055a68f5954b8741b3b25827e4',
    '4116fcf7b916b7ff3a38d8e09038a90f8eaf23daa06fd50af6eb6415d5e62595',
  ],
  [
    '2e51e743934855b37640f2ed4865b3f917622fe6b99516c6e889476cf71dfc4c',
    '04c64f8e3302274291e6551550d05fd84ed2648ae1fcf382d4ac51cb772bc3a5',
  ],
  [
    'a3d1ab8539149b12809b0d665af4f49630a8420d97148f1aedeff00f16ddc284',
    '7cac9bfc854499d50d3ffd8d9ca19eabf440f42124cbc97c78408645de5a239a',
  ],
];

for (const [index, stage] of stages.entries()) {
  test(`progress grid and distance samples match baseline for ${stage.title}`, () => {
    const map = ProgressMap.for(stage);
    const random = randomSource();
    const samples = new Float64Array(5000);
    for (let i = 0; i < samples.length; i++) {
      const x = random() * (map.cols * 0.25 + 20) + map.minX - 10;
      const y = random() * (map.rows * 0.25 + 50) + map.minY - 40;
      samples[i] = map.distanceAt(x, y);
    }
    assert.equal(digest(map.dist), expected[index][0]);
    assert.equal(digest(samples), expected[index][1]);
    assert.equal(ProgressMap.for(stage), map);
  });
}

// Reference implementation of the original sample interval, EMA and pass margin.
class ReferenceStandings {
  constructor() {
    this.generation = -1;
    this.lastSample = 0;
    this.order = [];
    this.scores = [];
    this.ranks = [];
  }

  update(stage, generation, elapsedMs, active, positions) {
    const first = generation !== this.generation;
    const changed = this.order.length !== active.length;
    if (!first && !changed && elapsedMs - this.lastSample < 50) return;
    const alpha = 1 - Math.exp(-(elapsedMs - this.lastSample) / 400);
    this.lastSample = elapsedMs;
    this.generation = generation;
    if (first) {
      this.order.length = this.scores.length = this.ranks.length = 0;
      for (const marble of active) this.order.push(marble.id);
    } else if (changed) {
      this.ranks.fill(-1);
      for (const marble of active) this.ranks[marble.id] = 0;
      let remaining = 0;
      for (const id of this.order) if (this.ranks[id] !== -1) this.order[remaining++] = id;
      this.order.length = remaining;
    }
    if (this.order.length > 1) {
      const map = ProgressMap.for(stage);
      for (const id of this.order) {
        const p = positions[id];
        const distance = map.distanceAt(p.x, p.y);
        this.scores[id] = first ? distance : this.scores[id] + alpha * (distance - this.scores[id]);
      }
      if (first) {
        this.order.sort((a, b) => this.scores[a] - this.scores[b] || positions[b].y - positions[a].y || a - b);
      } else {
        for (let i = 1; i < this.order.length; i++) {
          const id = this.order[i];
          let j = i;
          while (j > 0 && this.scores[id] + 0.25 < this.scores[this.order[j - 1]]) {
            this.order[j] = this.order[j - 1];
            j--;
          }
          this.order[j] = id;
        }
      }
    }
    for (let i = 0; i < this.order.length; i++) this.ranks[this.order[i]] = i;
  }
}

test('1000 standings preserve EMA, ordering, ranks and finishers over time', () => {
  const random = randomSource();
  const actual = new RaceStandings();
  const reference = new ReferenceStandings();
  const positions = Array.from({ length: 1000 }, () => ({ x: random() * 30 - 2, y: random() * 100 - 15 }));
  let active = positions.map((_, id) => ({ id }));
  for (let frame = 0; frame < 80; frame++) {
    const generation = frame < 60 ? 1 : 2;
    const elapsed = frame < 60 ? frame * 25 : (frame - 60) * 25;
    if (frame === 20 || frame === 40) active = active.filter((_, i) => i % 20 !== 0);
    for (const p of positions) {
      p.x += random() * 0.4 - 0.2;
      p.y += random() * 0.8 - 0.3;
    }
    const stage = stages[Math.floor(frame / 20) % stages.length];
    actual.update(stage, generation, elapsed, active, positions);
    reference.update(stage, generation, elapsed, active, positions);
    assert.deepEqual(actual.scores, reference.scores);
    assert.deepEqual(actual.order, reference.order);
    assert.deepEqual(actual.ranks, reference.ranks);
    for (let i = 0; i < active.length; i++) assert.equal(actual.idAt(i), reference.order[i]);
  }
});
