const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { applyFairnessEvent, applyFairnessEvents, projectFairnessEvents } = loadTypeScriptModule('src/fairness.ts');

test('indexed history replay matches incremental projection across lifecycle changes', () => {
  for (let seed = 1; seed <= 24; seed++) {
    let state = seed;
    const random = (limit) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 4294967296) * limit);
    };
    const events = [];
    const add = (type, fields) => {
      const timestamp = events.length + 1;
      events.push({ version: 2, eventId: `event-${timestamp}`, timestamp, type, ...fields });
    };
    add('epochStarted', { epochId: 'epoch-0' });
    for (let i = 0; i < 12; i++) {
      add('participantDiscovered', { participantId: `p${i}`, displayName: `p${i}`, active: true, excluded: false });
    }
    let epoch = 0;
    let draw = 0;
    for (let i = 0; i < 160; i++) {
      const id = `p${random(12)}`;
      switch (random(8)) {
        case 0:
          add('epochStarted', { epochId: `epoch-${++epoch}` });
          break;
        case 1:
          add('participantParticipationChanged', { participantId: id, active: Boolean(random(2)) });
          break;
        case 2:
          add('participantExclusionChanged', { participantId: id, excluded: Boolean(random(2)) });
          break;
        case 3:
          add('participantDiscovered', { participantId: id, displayName: id, active: true, excluded: false });
          break;
        case 4:
          add('drawVoided', { drawId: `draw-${random(draw + 1)}` });
          break;
        default: {
          const drawId = `draw-${draw++}`;
          const member = {
            participantId: id,
            displayName: id,
            active: true,
            excluded: false,
            included: true,
            effectiveBalance: 0,
          };
          add('drawPrepared', {
            drawId,
            epochId: `epoch-${epoch}`,
            seed: 'seed',
            mapIndex: 0,
            mapTitle: 'map',
            rawParticipantInputs: [id],
            winnerRange: { start: 0, end: 0 },
            skillsEnabled: false,
            fairnessEnabledAtDraw: true,
            policy: { id: 'strict-balance-v1', version: 1 },
            members: [member],
            entries: [
              { entryId: 'entry', displayName: id, rawInput: id, memberIds: [id], weight: 1, count: 1, marbleIds: [0] },
            ],
          });
          add('drawConfirmed', {
            drawId,
            winners: [
              {
                entryId: 'entry',
                entryDisplayName: id,
                marbleId: 0,
                members: [{ participantId: id, displayName: id }],
              },
            ],
          });
        }
      }
    }
    const incremental = projectFairnessEvents([]);
    for (const event of events) applyFairnessEvent(incremental, event);
    assert.deepEqual(projectFairnessEvents(events), incremental, `seed ${seed}`);
    const midpoint = Math.floor(events.length / 2);
    const batched = projectFairnessEvents(events.slice(0, midpoint));
    applyFairnessEvents(batched, events.slice(midpoint));
    assert.deepEqual(batched, incremental, `batch seed ${seed}`);
  }
});

test('a returning sole participant sets the minimum for the next new participant', () => {
  const projection = projectFairnessEvents([
    { version: 2, eventId: 'e', timestamp: 1, type: 'epochStarted', epochId: 'epoch' },
    {
      version: 2,
      eventId: 'a',
      timestamp: 2,
      type: 'participantDiscovered',
      participantId: 'a',
      displayName: 'A',
      active: true,
      excluded: false,
    },
  ]);
  projection.epochs[0].balances.a = 3;
  projection.participants[0].effectiveBalance = 3;
  const events = [
    { version: 2, eventId: 'out', timestamp: 3, type: 'participantInactive', participantId: 'a' },
    {
      version: 2,
      eventId: 'back',
      timestamp: 4,
      type: 'participantParticipationChanged',
      participantId: 'a',
      active: true,
    },
    {
      version: 2,
      eventId: 'new',
      timestamp: 5,
      type: 'participantDiscovered',
      participantId: 'b',
      displayName: 'B',
      active: true,
      excluded: false,
    },
  ];
  applyFairnessEvents(projection, events);
  assert.equal(projection.epochs[0].balances.b, 3);
  assert.equal(projection.participants[1].effectiveBalance, 3);
});

test('large result indexes count a team once, respect exclusions and reverse confirmed wins', () => {
  let timestamp = 0;
  const event = (type, fields) => ({ version: 2, type, eventId: String(++timestamp), timestamp, ...fields });
  const members = Array.from({ length: 20 }, (_, i) => ({
    participantId: String(i),
    displayName: String(i),
    active: true,
    excluded: i === 1,
    included: i !== 1,
    effectiveBalance: 0,
  }));
  const entries = members.slice(0, 10).map(({ participantId: id }, i) => ({
    entryId: id,
    displayName: id,
    rawInput: id,
    weight: 1,
    count: 1,
    marbleIds: [i],
    memberIds: i === 0 ? ['0', ...members.slice(10).map((m) => m.participantId)] : [id],
  }));
  const winners = entries.map(({ entryId, memberIds }, marbleId) => ({
    entryId,
    entryDisplayName: entryId,
    marbleId,
    members: memberIds.map((id) => ({ participantId: id, displayName: id })),
  }));
  const events = [
    event('epochStarted', { epochId: 'e' }),
    ...members.map((m) => event('participantDiscovered', m)),
    event('drawPrepared', {
      drawId: 'd',
      epochId: 'e',
      seed: 5,
      mapIndex: 0,
      mapTitle: 'map',
      rawParticipantInputs: [],
      winnerRange: { start: 0, end: 9 },
      skillsEnabled: true,
      fairnessEnabledAtDraw: true,
      policy: { id: 'strict-balance-v1', version: 1 },
      members,
      entries,
    }),
  ];
  const prepared = projectFairnessEvents(events);
  const confirm = event('drawConfirmed', { drawId: 'd', winners: [...winners, winners[0]] });
  applyFairnessEvent(prepared, confirm);
  const replayed = projectFairnessEvents([...events, confirm]);
  assert.deepEqual(replayed, prepared);
  assert.equal(replayed.draws[0].winners.length, 10);
  for (const participant of replayed.participants) {
    assert.equal(participant.actualWins, 1);
    assert.equal(participant.effectiveBalance, participant.excluded ? 0 : 1);
  }
  const voided = event('drawVoided', { drawId: 'd' });
  applyFairnessEvent(prepared, voided);
  assert.deepEqual(projectFairnessEvents([...events, confirm, voided]), prepared);
  assert.ok(
    prepared.participants.every((p) => p.actualWins === 0 && p.effectiveBalance === 0 && p.fairnessCountedWins === 0)
  );
});

test('a mass rejoin needs one minimum scan, preserving the first eligible return and later exclusions', () => {
  const size = 1000;
  let n = 0;
  const event = (type, id, fields = {}) => ({
    version: 2,
    type,
    participantId: id,
    eventId: String(++n),
    timestamp: n,
    ...fields,
  });
  const ids = Array.from({ length: size }, (_, i) => String(i));
  const view = projectFairnessEvents([
    event('epochStarted', undefined, { epochId: 'epoch' }),
    ...ids.map((id) => event('participantDiscovered', id, { displayName: id, active: false, excluded: id === '0' })),
  ]);
  let reads = 0;
  for (const [i, p] of view.participants.entries()) {
    let active = p.active;
    p.previousEffectiveBalance = i === 0 ? 8 : i === 1 ? 5 : i === 2 ? 12 : 1;
    Object.defineProperty(p, 'active', {
      get() {
        reads++;
        return active;
      },
      set(value) {
        active = value;
      },
      enumerable: true,
    });
  }
  applyFairnessEvents(
    view,
    ids.map((id) => event('participantParticipationChanged', id, { active: true }))
  );
  const balances = view.epochs[0].balances;
  assert.deepEqual(
    ids.slice(0, 4).map((id) => balances[id]),
    [8, 5, 12, 5]
  );
  assert.ok(reads <= 4 * size, `${reads} active checks for ${size} returning participants`);
  applyFairnessEvents(view, [
    ...ids.slice(3).map((id) => event('participantInactive', id)),
    event('participantExclusionChanged', '1', { excluded: true }),
    event('participantParticipationChanged', '4', { active: true }),
    event('participantExclusionChanged', '0', { excluded: false }),
    event('participantParticipationChanged', '5', { active: true }),
  ]);
  assert.equal(balances['4'], 12);
  assert.equal(balances['5'], 8);
});
