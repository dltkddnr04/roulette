// Compare the same profile switches on production bundles in fresh browser contexts.
const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const { withBuild } = require('./benchmark-page.cjs');

const { values } = parseArgs({
  options: {
    'dist-dir': { type: 'string', default: 'dist' },
    profile: { type: 'string', default: 'desktop' },
    'max-rows': { type: 'string' },
  },
});

async function measureInPage() {
  const game = window.roulette;
  const size = 100;
  const rounds = 250;
  const base = (type, eventId) => ({ type, eventId, timestamp: 1, version: 2 });
  const names = Array.from({ length: size }, (_, i) => `Member ${i}`);
  const members = names.map((name) => ({
    participantId: name,
    displayName: name,
    active: true,
    excluded: false,
    included: true,
    effectiveBalance: 0,
  }));
  const entries = names.map((name, i) => ({
    entryId: `entry-${i}`,
    displayName: name,
    rawInput: name,
    memberIds: [name],
    weight: 1,
    count: 1,
    marbleIds: [i],
  }));
  const events = [
    { ...base('epochStarted', 'initial'), epochId: 'epoch' },
    ...names.map((name) => ({
      ...base('participantDiscovered', name),
      participantId: name,
      displayName: name,
      active: true,
      excluded: false,
    })),
  ];
  for (let n = 0; n < rounds; n++) {
    const drawId = `round-${n}`;
    events.push(
      {
        ...base('drawPrepared', `pre-${n}`),
        drawId,
        epochId: 'epoch',
        seed: drawId,
        mapIndex: 0,
        mapTitle: 'Map',
        rawParticipantInputs: names,
        winnerRange: { start: 0, end: 0 },
        skillsEnabled: false,
        fairnessEnabledAtDraw: true,
        policy: { id: 'strict-balance-v1', version: 1 },
        members,
        entries,
      },
      { ...base('drawCancelled', `end-${n}`), drawId, reason: 'Cancelled' }
    );
  }

  const ids = [];
  for (const name of ['Left', 'Right']) {
    await game.importFairnessData({ version: 2, mode: 'simple', profile: { name }, events });
    ids.push((await game.getFairnessState()).activeProfileId);
  }
  if (ids[0] === ids[1]) throw new Error('Profile import did not switch profiles');

  const proto = IDBObjectStore.prototype;
  const read = proto.getAll;
  let maxRows = 0;
  let maxMembers = 0;
  proto.getAll = function (...args) {
    const request = read.apply(this, args);
    if (this.name === 'events') {
      request.addEventListener('success', () => {
        const records = request.result;
        let storedMembers = 0;
        for (const row of records) storedMembers += row.event?.members?.length ?? 0;
        maxRows = Math.max(maxRows, records.length);
        maxMembers = Math.max(maxMembers, storedMembers);
      });
    }
    return request;
  };
  const elapsed = [];
  try {
    for (let i = 0; i < 9; i++) {
      const start = performance.now();
      await game.selectFairnessProfile(ids[i % 2]);
      if (i >= 2) elapsed.push(performance.now() - start);
      const view = await game.getFairnessState({ deferDrawDetails: true });
      if (
        !view.available ||
        view.activeProfileId !== ids[i % 2] ||
        view.participants.length !== size ||
        view.recentDraws[0]?.id !== `round-${rounds - 1}`
      )
        throw new Error('Incomplete profile switch');
    }
  } finally {
    proto.getAll = read;
  }
  const restored = await game.exportFairnessData();
  return {
    profiles: ids.length,
    rounds,
    size,
    eventCount: restored.events.length,
    maxRows,
    maxMembers,
    medianMs: Number(elapsed.sort((a, b) => a - b)[3].toFixed(2)),
  };
}

withBuild(values['dist-dir'], values.profile, {}, async (page) => {
  const result = await page.evaluate(measureInPage);
  assert.equal(result.eventCount, 1 + result.size + result.rounds * 2);
  assert.ok(result.maxRows > 0 && result.maxMembers > 0);
  if (values['max-rows']) {
    const limit = Number(values['max-rows']);
    assert.ok(result.maxRows <= limit, `Read ${result.maxRows} history rows at once, expected at most ${limit}`);
    assert.ok(result.maxMembers <= limit * result.size);
  }
  console.log(JSON.stringify({ profile: values.profile, ...result }));
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
