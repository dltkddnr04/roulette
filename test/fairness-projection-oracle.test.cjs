// Independent ledger model for cumulative Fairness histories.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const {
  applyFairnessEvent,
  applyFairnessEvents,
  projectFairnessEvents,
  validateFairnessExport,
  evaluateStrictBalanceEntries,
} = loadTypeScriptModule('src/fairness.ts');

function randomSource(seed) {
  let state = seed >>> 0;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * limit);
  };
}

class Ledger {
  constructor() {
    this.people = new Map();
    this.epochs = new Map();
    this.draws = new Map();
    this.current = null;
  }

  minimum() {
    const balances = [...this.people.values()]
      .filter((p) => p.active && !p.excluded)
      .map((p) => this.current?.balances.get(p.id) ?? 0);
    return balances.length ? Math.min(...balances) : 0;
  }

  apply(event) {
    const person = this.people.get(event.participantId);
    switch (event.type) {
      case 'epochStarted': {
        const epoch = { id: event.epochId, balances: new Map(), wins: new Map() };
        for (const p of this.people.values()) {
          p.previous = 0;
          if (p.active) epoch.balances.set(p.id, 0);
        }
        this.epochs.set(epoch.id, epoch);
        this.current = epoch;
        break;
      }
      case 'participantDiscovered': {
        const initial = this.minimum();
        this.people.set(event.participantId, {
          id: event.participantId,
          displayName: event.displayName,
          createdAt: event.timestamp,
          active: event.active,
          excluded: event.excluded,
          actualWins: 0,
          fairnessCountedWins: 0,
          previous: 0,
          history: [{ timestamp: event.timestamp, active: event.active }],
        });
        if (event.active && this.current) this.current.balances.set(event.participantId, initial);
        break;
      }
      case 'participantRenamed':
        person.displayName = event.displayName;
        break;
      case 'participantExclusionChanged':
        person.excluded = event.excluded;
        break;
      case 'participantInactive':
      case 'participantParticipationChanged': {
        const active = event.type === 'participantInactive' ? false : event.active;
        if (person.active === active) break;
        if (!active) {
          person.previous = this.current?.balances.get(person.id) ?? 0;
          person.active = false;
        } else {
          const balance = Math.max(person.previous, this.minimum());
          person.active = true;
          this.current?.balances.set(person.id, balance);
        }
        person.history.push({ timestamp: event.timestamp, active });
        break;
      }
      case 'drawPrepared':
        this.draws.set(event.drawId, { event, status: 'prepared', winners: [] });
        break;
      case 'drawConfirmed': {
        const draw = this.draws.get(event.drawId);
        draw.status = 'confirmed';
        draw.winners = event.winners;
        this.credit(draw, 1);
        break;
      }
      case 'drawVoided': {
        const draw = this.draws.get(event.drawId);
        this.credit(draw, -1);
        draw.status = 'voided';
        break;
      }
      case 'drawCancelled':
      case 'drawFailed':
        this.draws.get(event.drawId).status = event.type === 'drawCancelled' ? 'cancelled' : 'failed';
        break;
    }
  }

  credit(draw, delta) {
    const epoch = this.epochs.get(draw.event.epochId);
    for (const winner of draw.winners) {
      const entry = draw.event.entries.find((e) => e.entryId === winner.entryId);
      for (const id of entry.memberIds) {
        const person = this.people.get(id);
        const snapshot = draw.event.members.find((p) => p.participantId === id);
        person.actualWins += delta;
        if (!snapshot.active || snapshot.excluded || !snapshot.included) continue;
        person.fairnessCountedWins += delta;
        epoch.balances.set(id, (epoch.balances.get(id) ?? 0) + delta);
        epoch.wins.set(id, (epoch.wins.get(id) ?? 0) + delta);
        if (!person.active && epoch === this.current) person.previous = epoch.balances.get(id);
      }
    }
  }

  view() {
    return {
      currentEpochId: this.current?.id ?? null,
      participants: [...this.people.values()].map((p) => ({
        id: p.id,
        displayName: p.displayName,
        createdAt: p.createdAt,
        active: p.active,
        excluded: p.excluded,
        actualWins: p.actualWins,
        fairnessCountedWins: p.fairnessCountedWins,
        currentEpochWins: this.current?.wins.get(p.id) ?? 0,
        effectiveBalance: this.current?.balances.get(p.id) ?? 0,
        previousEffectiveBalance: p.previous,
        participationHistory: p.history,
      })),
      epochs: [...this.epochs.values()].map((e) => ({
        id: e.id,
        balances: Object.fromEntries(e.balances),
        wins: Object.fromEntries(e.wins),
      })),
      draws: [...this.draws].map(([id, d]) => ({ id, status: d.status, winners: d.winners })),
    };
  }
}

function projectionView(p) {
  return {
    currentEpochId: p.currentEpochId,
    participants: p.participants,
    epochs: p.epochs.map(({ id, balances, wins }) => ({ id, balances, wins })),
    draws: p.draws.map(({ id, status, winners }) => ({ id, status, winners })),
  };
}

function runHistory(seed) {
  const random = randomSource(seed);
  const ledger = new Ledger();
  const single = projectFairnessEvents([]);
  const batch = projectFairnessEvents([]);
  const events = [];
  let flushed = 0;
  let participantNumber = 0;
  let drawNumber = 0;
  let epochNumber = 0;
  function emit(type, fields) {
    const timestamp = events.length + 1;
    const event = { version: 2, eventId: `event-${timestamp}`, timestamp, type, ...fields };
    events.push(event);
    ledger.apply(event);
    applyFairnessEvent(single, event);
    assert.deepEqual(
      JSON.parse(JSON.stringify(projectionView(single))),
      ledger.view(),
      `seed ${seed} event ${timestamp}`
    );
    if (events.length - flushed >= 11) {
      applyFairnessEvents(batch, events.slice(flushed));
      flushed = events.length;
      assert.deepEqual(
        JSON.parse(JSON.stringify(projectionView(batch))),
        ledger.view(),
        `batch seed ${seed} event ${timestamp}`
      );
      assert.deepEqual(projectFairnessEvents(events), single, `replay seed ${seed} event ${timestamp}`);
    }
  }
  function discover() {
    const id = `p-${participantNumber++}`;
    emit('participantDiscovered', {
      participantId: id,
      displayName: id,
      active: random(5) !== 0,
      excluded: random(6) === 0,
    });
  }
  function epoch() {
    emit('epochStarted', { epochId: `epoch-${epochNumber++}` });
  }
  epoch();
  for (let i = 0; i < 8; i++) discover();
  for (let step = 0; step < 250; step++) {
    const people = [...ledger.people.values()];
    const p = people[random(people.length)];
    const pending = [...ledger.draws.values()].filter((d) => d.status === 'prepared');
    const confirmed = [...ledger.draws.values()].filter((d) => d.status === 'confirmed');
    const action = random(12);
    if (action === 0 && people.length < 24) discover();
    else if (action === 1) epoch();
    else if (action === 2) emit('participantParticipationChanged', { participantId: p.id, active: !p.active });
    else if (action === 3) emit('participantExclusionChanged', { participantId: p.id, excluded: !p.excluded });
    else if (action === 4) emit('participantRenamed', { participantId: p.id, displayName: `${p.id}-name-${step}` });
    else if (action === 5 && confirmed.length) {
      const d = confirmed[random(confirmed.length)];
      emit('drawVoided', { drawId: d.event.drawId });
    } else if (action === 6 && pending.length) {
      const d = pending[random(pending.length)];
      emit(random(2) ? 'drawCancelled' : 'drawFailed', { drawId: d.event.drawId, reason: 'test' });
    } else if (action === 7 && pending.length) {
      const d = pending[random(pending.length)];
      const entry = d.event.entries[random(d.event.entries.length)];
      emit('drawConfirmed', {
        drawId: d.event.drawId,
        winners: [
          {
            entryId: entry.entryId,
            entryDisplayName: entry.displayName,
            marbleId: entry.marbleIds[0],
            members: entry.memberIds.map((id) => ({
              participantId: id,
              displayName: d.event.members.find((m) => m.participantId === id).displayName,
            })),
          },
        ],
      });
    } else {
      const shuffled = people.slice();
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      let cursor = 0;
      let marble = 0;
      const entries = [];
      while (cursor < shuffled.length && entries.length < 5) {
        const size = Math.min(1 + random(3), shuffled.length - cursor);
        const ids = shuffled.slice(cursor, cursor + size).map((x) => x.id);
        cursor += size;
        const count = 1 + random(3);
        const entryId = `entry-${entries.length}`;
        entries.push({
          entryId,
          displayName: ids.join('+'),
          rawInput: ids.join('+'),
          memberIds: ids,
          weight: 1,
          count,
          marbleIds: Array.from({ length: count }, () => marble++),
        });
      }
      const included = new Set(entries.flatMap((e) => e.memberIds));
      emit('drawPrepared', {
        drawId: `draw-${drawNumber++}`,
        epochId: ledger.current.id,
        seed: step,
        mapIndex: 0,
        mapTitle: 'test',
        rawParticipantInputs: entries.map((e) => e.rawInput),
        winnerRange: { start: 0, end: 0 },
        skillsEnabled: true,
        fairnessEnabledAtDraw: !!random(2),
        policy: { id: 'strict-balance-v1', version: 1 },
        members: people.map((x) => ({
          participantId: x.id,
          displayName: x.displayName,
          active: x.active,
          excluded: x.excluded,
          included: included.has(x.id),
          effectiveBalance: ledger.current.balances.get(x.id) ?? 0,
        })),
        entries,
      });
    }
  }
  applyFairnessEvents(batch, events.slice(flushed));
  assert.deepEqual(JSON.parse(JSON.stringify(projectionView(batch))), ledger.view());
  assert.deepEqual(projectFairnessEvents(events), single);
  validateFairnessExport({ version: 2, mode: 'complete', events });
}

test('cumulative histories agree with an independent ledger for single, batch and replay paths', () => {
  for (const seed of [1, 42, 917, 0xdeadbeef, 0x12345678]) runHistory(seed);
});

test('team eligibility compares exact rational balances against a BigInt oracle', () => {
  const random = randomSource(9917);
  for (let round = 0; round < 500; round++) {
    const entries = Array.from({ length: 2 + random(10) }, (_, i) => ({
      id: `entry-${i}`,
      members: Array.from({ length: 1 + random(8) }, (_, j) => ({
        id: `p-${i}-${j}`,
        active: random(5) !== 0,
        excluded: random(5) === 0,
        effectiveBalance: round % 2 ? Number.MAX_SAFE_INTEGER - random(100) : random(20),
      })),
    }));
    let minimum = null;
    let eligible = [];
    const active = [];
    const ineligible = [];
    for (const entry of entries) {
      if (!entry.members.some((p) => p.active)) continue;
      active.push(entry.id);
      const included = entry.members.filter((p) => p.active && !p.excluded);
      if (!included.length) {
        ineligible.push(entry.id);
        continue;
      }
      const sum = included.reduce((a, p) => a + BigInt(p.effectiveBalance), 0n);
      const count = BigInt(included.length);
      const cmp = minimum ? sum * minimum.count - minimum.sum * count : -1n;
      if (cmp < 0n) {
        minimum = { sum, count };
        eligible = [];
      }
      if (cmp <= 0n) eligible.push(entry.id);
    }
    assert.deepEqual(
      evaluateStrictBalanceEntries(entries),
      {
        eligibleEntryIds: eligible,
        activeEntryIds: active,
        ineligibleEntryIds: ineligible,
      },
      `round ${round}`
    );
  }
});

test('seeded entry eligibility and draw snapshots match the physical preview permutation', () => {
  const { createEligibilityCheck } = loadTypeScriptModule('src/fairness/eligibility.ts');
  const { buildDrawDraft, mapMarbleIdsToEntries } = loadTypeScriptModule('src/fairness/draw.ts');
  const { createMarblePreviewStates } = loadTypeScriptModule('src/raceSimulation.ts');
  const random = randomSource(3187);
  for (let trial = 0; trial < 100; trial++) {
    const seed = random(0x100000000);
    const entries = Array.from({ length: 1 + random(9) }, (_, i) => ({
      entryId: `entry-${i}`,
      displayName: `Entry ${i}`,
      rawInput: `Entry ${i}`,
      memberIds: [`person-${i}`],
      weight: 1,
      count: 1 + random(5),
    }));
    const count = entries.reduce((sum, e) => sum + e.count, 0);
    // Independent implementation of the numeric-seed PRNG and Fisher-Yates.
    let state = seed >>> 0;
    const next = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = Math.imul(state ^ (state >>> 15), state | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
    };
    const order = Array.from({ length: count }, (_, i) => i);
    for (let i = count - 1; i >= 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const expected = new Map();
    for (const entry of entries) {
      entry.expectedMarbles = Array.from({ length: entry.count }, () => order.pop());
      for (const id of entry.expectedMarbles) expected.set(id, entry.entryId);
    }
    const preview = createMarblePreviewStates(
      entries.map((e) => ({ name: e.entryId, weight: 1, count: e.count })),
      count,
      Array.from({ length: count }, () => ({ x: 0, y: 0 })),
      seed
    );
    for (const marble of preview) assert.equal(marble.name, expected.get(marble.id));
    const mapped = mapMarbleIdsToEntries(seed, entries);
    for (const [id, owner] of expected) assert.equal(mapped.get(id), owner);

    const eligible = entries.filter(() => random(2)).map((e) => e.entryId);
    const rank = random(count);
    const check = createEligibilityCheck({
      syncedInputs: entries,
      eligibleEntryIds: eligible,
      request: { winnerRange: { end: rank } },
      totalCount: count,
    });
    const winners = Array.from({ length: count }, (_, i) => (i + trial) % count).slice(0, rank + 1);
    const winnerOwners = winners.map((id) => expected.get(id));
    const result = check(seed, winners);
    if (eligible.includes(winnerOwners[rank])) {
      assert.deepEqual(result, { seed, winnerMarbleIds: winners, winnerEntryIds: winnerOwners });
    } else {
      assert.equal(result, null);
    }
    if (rank > 0) assert.equal(check(seed, Array(rank + 1).fill(winners[0])), null);

    const projection = {
      currentEpochId: 'epoch',
      participants: entries.map((e) => ({
        id: e.memberIds[0],
        displayName: e.displayName,
        active: true,
        excluded: false,
        effectiveBalance: 0,
      })),
    };
    const draft = buildDrawDraft(
      {
        stage: { title: 'test' },
        mapIndex: 0,
        participantInputs: entries.map((e) => e.rawInput),
        winnerRange: { start: 0, end: rank },
        skillsEnabled: true,
      },
      seed,
      entries,
      count,
      true,
      projection,
      () => 'id'
    );
    for (const [i, entry] of draft.entries.entries()) assert.deepEqual(entry.marbleIds, entries[i].expectedMarbles);
  }
});

test('eligibility selects the actual headless finisher at the requested rank', async () => {
  const { createEligibilityCheck } = loadTypeScriptModule('src/fairness/eligibility.ts');
  const { mapMarbleIdsToEntries } = loadTypeScriptModule('src/fairness/draw.ts');
  const { simulateHeadlessRace } = loadTypeScriptModule('src/headlessSimulation.ts');
  const { getMarbleSpawnLayout } = loadTypeScriptModule('src/utils/marbleSpawn.ts');
  const stage = {
    title: 'oracle',
    finish: { y: 8 },
    camera: { zoomTriggerY: 6 },
    spawn: { origin: { x: 10, y: 1 }, maxColumns: 8, columnSpacing: 0.6, rowSpacing: 1, maxUnshiftedRows: 5 },
    entities: [],
  };
  const entries = [
    { entryId: 'team', count: 3 },
    { entryId: 'solo', count: 2 },
    { entryId: 'other', count: 1 },
  ];
  const participants = entries.map((e) => ({ name: e.entryId, count: e.count, weight: 1 }));
  const previousFetch = globalThis.fetch;
  const previousLog = console.log;
  globalThis.fetch = undefined;
  console.log = () => {};
  try {
    for (const seed of [0, 1, 29, 'team-physical']) {
      const owners = mapMarbleIdsToEntries(seed, entries);
      for (const rank of [0, 2, 4]) {
        const result = await simulateHeadlessRace(
          {
            seed,
            stage,
            participants,
            totalCount: 6,
            skillsEnabled: true,
            targetRank: rank,
            spawnPositions: getMarbleSpawnLayout(6, stage.spawn).positions,
          },
          { stepLimit: 1000 }
        );
        const expectedOwners = result.finishedMarbleIds.map((id) => owners.get(id));
        for (const eligible of entries.map((e) => e.entryId)) {
          const check = createEligibilityCheck({
            syncedInputs: entries,
            eligibleEntryIds: [eligible],
            request: { winnerRange: { end: rank } },
            totalCount: 6,
          });
          const candidate = check(seed, result.finishedMarbleIds);
          if (expectedOwners[rank] === eligible) {
            assert.deepEqual(candidate?.winnerEntryIds, expectedOwners);
          } else assert.equal(candidate, null);
        }
      }
    }
  } finally {
    globalThis.fetch = previousFetch;
    console.log = previousLog;
  }
});
