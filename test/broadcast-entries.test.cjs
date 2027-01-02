const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { DEFAULT_COMMANDS, parseCommands } = loadTypeScriptModule('src/broadcast/rules.ts');
const { donationMarbles, EntryQueue, prepareEntry } = loadTypeScriptModule('src/broadcast/server/entries.ts');
const normalizeEntry = (...args) => prepareEntry(...args)?.() ?? null;
const { admitEntries } = loadTypeScriptModule('src/broadcast/server/enrollment.ts');
const { MAX_ENTRY_BATCH } = loadTypeScriptModule('src/broadcast/platforms.ts');
const { roomRoster } = loadTypeScriptModule('src/sharedRoomProtocol.ts');
const rules = { chat: true, donation: true, multiply: true, step: 1000, cap: 100 };
const commands = parseCommands(DEFAULT_COMMANDS);
const chat = { type: 'chat', eventId: 'item', userId: 'private-account', displayName: 'Guest', text: ' !참가 ' };
const gift = { type: 'donation', eventId: 'gift', userId: chat.userId, displayName: 'Guest', amount: 4300 };

test('join commands are exact, case insensitive, configurable and disabled for overlay-only sources', async () => {
  assert.deepEqual(parseCommands(' !Join, ,!승차, ,  /PLAY , '), ['!join', '!승차', '/play']);
  const map = (text, overrides = {}, platform = 'twitch') =>
    normalizeEntry('ABC', platform, { ...chat, text }, { ...rules, ...overrides }, commands);
  assert.deepEqual(commands, ['!참가', '!참여', '!join']);
  for (const message of ['!참가', ' !참여 ', ' !JOIN \n']) {
    const entry = await map(message);
    assert.equal(entry.count, 1);
    assert.equal(entry.cap, 1);
    assert.equal(entry.kind, 'chat');
  }
  for (const message of ['!join guest', 'hello!join', '', '!참가!', '!승차', '/join', '/Join', '/join*5'])
    assert.equal(map(message), null);
  const custom = await normalizeEntry('ABC', 'chzzk', { ...chat, text: '/Join' }, rules, parseCommands('/join'));
  assert.equal(custom.count, 1);
  assert.equal(map('!참가', { chat: false }), null);
  assert.equal(map('!참가', {}, 'toonation'), null);
  assert.equal(normalizeEntry('ABC', 'chzzk', chat, rules, []), null);
});

test('retired providers cannot issue either chat or donation entries', () => {
  for (const event of [chat, gift]) assert.equal(normalizeEntry('ABC', 'afreeca', event, rules, commands), null);
});

test('SOOP accepts chat and donation entries at its registered star balloon rate', async () => {
  const { platforms } = loadTypeScriptModule('src/broadcast/platforms.ts');
  const joined = await normalizeEntry('ABC', 'soop', chat, rules, commands);
  const donated = await normalizeEntry(
    'ABC',
    'soop',
    gift,
    { ...rules, cap: 1000, wonPerUnit: platforms.soop.wonPerUnit },
    commands
  );
  assert.equal(joined.kind, 'chat');
  assert.equal(donated.count, 430);
});

test('each donation uses the configured native unit and is floored before the limited grant', () => {
  for (const [amount, expected] of [
    [1, 0],
    [999, 0],
    [1000, 1],
    [1999, 1],
    [3001, 3],
    [101000, 100],
  ]) {
    assert.equal(donationMarbles(amount, rules), expected);
    assert.equal(donationMarbles(amount, { ...rules, multiply: false }), 1);
  }
  for (const amount of [0, -1, 1.5, '1000', Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    assert.equal(donationMarbles(amount, rules), 0);
    assert.equal(donationMarbles(amount, { ...rules, multiply: false }), 0);
  }
  for (const invalid of [
    { donation: false },
    { cap: 0 },
    { cap: 1001 },
    { cap: 1.5 },
    { step: 0 },
    { step: 0.5 },
    { step: NaN },
  ]) {
    assert.equal(donationMarbles(2000, { ...rules, ...invalid }), 0);
  }
});

test('KRW rates convert each platform unit before flooring and applying the cap', () => {
  const cases = [
    [10, 99, 0],
    [10, 100, 1],
    [10, 199, 1],
    [10, 250, 2],
    [1, 999, 0],
    [1, 1000, 1],
    [1, 2999, 2],
    [2.5, 399, 0],
    [2.5, 400, 1],
    [2.5, 799, 1],
    [2.5, 800, 2],
    [0.01, 99999, 0],
    [0.01, 100000, 1],
    [0.01, Number.MAX_SAFE_INTEGER, 100],
    [1000000, Number.MAX_SAFE_INTEGER, 100],
  ];
  for (const [wonPerUnit, amount, expected] of cases)
    assert.equal(donationMarbles(amount, { ...rules, wonPerUnit }), expected, `${wonPerUnit} × ${amount}`);
  assert.equal(donationMarbles(400, { ...rules, wonPerUnit: 2.5, cap: 1 }), 1);
  assert.equal(donationMarbles(1, { ...rules, multiply: false, wonPerUnit: 0.01 }), 1);
  for (const wonPerUnit of [0, -1, 0.001, 1.234, 1000001, NaN, Infinity, '10', null])
    assert.equal(donationMarbles(1000, { ...rules, wonPerUnit }), 0);
  // Older hosts omit the rate and express the threshold in native units.
  assert.equal(donationMarbles(1999, rules), 1);
  assert.equal(donationMarbles(2000, rules), 2);
});

test('entry keys are scoped to a room and platform, with no raw text, account, receipt or roulette syntax', async () => {
  const map = (source = 'chzzk', room = 'ABC', event = gift) => normalizeEntry(room, source, event, rules, commands);
  const first = await map();
  const repeated = await map();
  const same = await map('chzzk', 'ABC', { ...chat, eventId: gift.eventId, displayName: 'Renamed' });
  assert.deepEqual(first, repeated);
  assert.equal(first.identity, same.identity);
  assert.notEqual(first.eventId, same.eventId);
  for (const other of [
    await map('twitch'),
    await map('chzzk', 'DEF'),
    await map('chzzk', 'ABC', { ...gift, userId: 'other', eventId: 'other' }),
  ]) {
    assert.notEqual(first.identity, other.identity);
    assert.notEqual(first.eventId, other.eventId);
  }
  assert.match(first.identity, /^[a-f0-9]{64}$/);
  assert.match(first.eventId, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(first).sort(), ['cap', 'count', 'displayName', 'eventId', 'identity', 'kind', 'source']);
  assert.doesNotMatch(JSON.stringify([first, same]), /private-account|!참가|"amount"|"gift"/);
  const tricky = await map('twitch', 'ABC', { ...chat, displayName: '  ｍ＋a＊999, Ａ＼b／\u202ec  ' });
  assert.equal(tricky.displayName, 'm·a·999· A·b·c');
  for (const invalid of [
    { userId: ' ' },
    { eventId: '' },
    { displayName: '\u202e' },
    { displayName: 'x'.repeat(129) },
    { displayName: '\u0000' },
  ])
    assert.equal(map('twitch', 'ABC', { ...chat, ...invalid }), null);
});

test('same account retains its name and has separate chat and donation limits across batches', async () => {
  const state = { participants: [], nextParticipantOrder: 0, donationIds: [], chatIds: [] };
  const add = async (...events) =>
    admitEntries(
      state,
      await Promise.all(events.map((event) => normalizeEntry('ABC', 'chzzk', event, { ...rules, cap: 5 }, commands))),
      1,
      () => String(state.participants.length)
    );
  assert.deepEqual(await add(gift, chat, gift), { added: 5, skipped: 1, limited: 0 });
  assert.deepEqual(
    await add({ ...chat, displayName: 'Another' }, { ...gift, displayName: 'Another', eventId: 'second' }),
    { added: 1, skipped: 1, limited: 1 }
  );
  assert.deepEqual(roomRoster(state.participants), ['Guest*6']);
  state.participants = [];
  assert.deepEqual(await add(gift), { added: 0, skipped: 1, limited: 0 });
  assert.deepEqual(await add(chat), { added: 0, skipped: 1, limited: 0 });
  assert.deepEqual(await add({ ...chat, userId: 'second' }, { ...chat, eventId: 'fresh' }), {
    added: 2,
    skipped: 0,
    limited: 0,
  });
  assert.equal(state.participants.length, 2);
  assert.notEqual(state.participants[0].displayName, state.participants[1].displayName);
});

test('a donation followed by a chat command from the same viewer has only one first-join card', async (t) => {
  const state = { participants: [], nextParticipantOrder: 0, donationIds: [], chatIds: [] };
  const notices = [];
  const room = {
    status: 'connected',
    roomCode: 'ABC',
    currentSnapshot: { status: 'open', roundEntryPolicy: 'next' },
    async submitEntries(entries, _admitted, awarded) {
      assert.doesNotMatch(JSON.stringify(entries), /"amount"|private-account/);
      return admitEntries(state, entries, 1, () => String(state.participants.length), awarded);
    },
  };
  const queue = new EntryQueue(
    room,
    () => {},
    (items) => notices.push(...items)
  );
  t.after(() => queue.close());
  const options = { ...rules, notifications: true };
  for (const event of [gift, chat, gift]) queue.receive('chzzk', event, options, commands);
  await queue.flush();
  assert.deepEqual(roomRoster(state.participants), ['Guest*5']);
  assert.deepEqual(notices, [{ kind: 'donation', source: 'chzzk', displayName: 'Guest', amount: 4300, marbles: 4 }]);
  queue.receive('chzzk', { ...gift, eventId: 'later' }, options, commands);
  await queue.flush();
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[1], notices[0]);
  assert.doesNotMatch(JSON.stringify(state), /"amount"|private-account/);
});

function fixture(t, respond) {
  const reports = [];
  const batches = [];
  const room = {
    status: 'connected',
    roomCode: 'ABC',
    currentSnapshot: { status: 'open', roundEntryPolicy: 'next' },
    async submitEntries(entries) {
      batches.push(entries);
      return respond ? respond(entries, batches.length) : { limited: 0 };
    },
  };
  const queue = new EntryQueue(room, (...args) => reports.push(args));
  const receive = (i) =>
    queue.receive(
      'twitch',
      { ...gift, displayName: String(i), userId: String(i), eventId: String(i) },
      rules,
      commands
    );
  t.after(() => queue.close());
  return { room, queue, receive, batches, reports };
}

test('burst admission preserves order, limits batches, and finishes a start barrier under continuous arrivals', async (t) => {
  const { receive, batches, queue } = fixture(t, (_entries, number) => {
    if (number === 2) receive('late');
    return { limited: 0 };
  });
  const count = MAX_ENTRY_BATCH * 2;
  for (let i = 0; i < count; i++) receive(i);
  await Promise.all([queue.flush(), queue.flush()]);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [MAX_ENTRY_BATCH, MAX_ENTRY_BATCH]
  );
  assert.deepEqual(
    batches.flat().map((entry) => entry.displayName),
    Array.from({ length: count }, (_, i) => String(i))
  );
  await queue.flush();
  assert.equal(batches[2][0].displayName, 'late');
});

test('a lost receipt can be retried with the same keys, and broken batches are reported after bounded retries', async (t) => {
  const { room, queue, receive, batches, reports } = fixture(t, (_entries, number) => {
    if (number !== 2) throw Error('disconnected');
    return { limited: 1 };
  });
  room.status = 'reconnecting';
  receive(1);
  await assert.rejects(queue.flush());
  assert.equal(batches.length, 0);
  room.status = 'connected';
  await assert.rejects(queue.flush());
  await queue.flush();
  assert.deepEqual(batches[0], batches[1]);
  assert.deepEqual(reports, [[1, false]]);
  receive(2);
  for (let i = 0; i < 4; i++) await assert.rejects(queue.flush());
  await queue.flush();
  assert.equal(batches.length, 6);
  assert.deepEqual(reports, [
    [1, false],
    [1, true],
  ]);
});

test('a full queue never starts background hashing work for overflow or unused entries', (t) => {
  const { receive, reports, queue } = fixture(t);
  const digest = t.mock.method(crypto.subtle, 'digest');
  for (let i = 0; i < 1001; i++) receive(i);
  assert.deepEqual(reports, [[1, true]]);
  assert.equal(digest.mock.callCount(), 0);
  queue.discard();
});

test('pause applies before enqueue and again before send, and closure discards pending work', async (t) => {
  const { room, queue, receive, batches } = fixture(t);
  const snapshot = room.currentSnapshot;
  receive('waiting');
  snapshot.roundEntryPolicy = 'pause';
  snapshot.scheduledRound = { status: 'scheduled' };
  receive('too late');
  await queue.flush();
  snapshot.scheduledRound.status = 'running';
  receive('paused');
  snapshot.scheduledRound.status = 'finished';
  receive('accepted');
  await queue.flush();
  snapshot.roundEntryPolicy = 'next';
  snapshot.scheduledRound.status = 'running';
  receive('next');
  await queue.flush();
  receive('never');
  queue.close();
  receive('ignored');
  await queue.flush();
  assert.deepEqual(
    batches.flat().map((entry) => entry.displayName),
    ['accepted', 'next']
  );
});

test('clearing a roster retires queued entries and an unconfirmed batch without losing new arrivals', async (t) => {
  for (const failed of [true, false]) {
    let deliver;
    let started;
    const sent = new Promise((resolve) => {
      started = resolve;
    });
    const { queue, batches, receive, reports } = fixture(t, (_entries, number) => {
      if (number > 1) return { limited: 0 };
      started();
      return new Promise((resolve, reject) => {
        deliver = () => (failed ? reject(Error('timeout')) : resolve({ limited: 1 }));
      });
    });
    receive('waiting');
    queue.discard();
    receive('unconfirmed');
    const pending = queue.flush();
    await sent;
    receive('before clear');
    queue.discard();
    receive('after clear');
    deliver();
    await pending;
    await queue.flush();
    assert.deepEqual(
      batches.flat().map((entry) => entry.displayName),
      ['unconfirmed', 'after clear']
    );
    assert.deepEqual(reports, []);
  }
});

test('a nickname burst fills holes in order across QR names, platform suffixes and removals', () => {
  const state = {
    participants: ['같은이름', '같은이름 (Twitch 2)', '같은이름 (tWiTcH 4)'].map((displayName) => ({ displayName })),
    nextParticipantOrder: 3,
    donationIds: [],
    chatIds: [],
  };
  let index = 0;
  const chat = (source, displayName = '같은이름') => ({
    kind: 'chat',
    source,
    identity: String(++index),
    eventId: String(index),
    displayName,
    count: 1,
    cap: 1,
  });
  const admit = (...events) => admitEntries(state, events, 1, () => String(state.nextParticipantOrder));
  admit(chat('twitch'), chat('twitch'), chat('chzzk'), chat('twitch'), chat('chzzk'));
  assert.deepEqual(
    state.participants.slice(3).map((p) => p.displayName),
    ['같은이름 (Twitch)', '같은이름 (Twitch 3)', '같은이름 (CHZZK)', '같은이름 (Twitch 5)', '같은이름 (CHZZK 2)']
  );
  state.participants.splice(1, 1);
  admit(chat('twitch'));
  assert.equal(state.participants.at(-1).displayName, '같은이름 (Twitch 2)');
  const long = '🎲'.repeat(64);
  admit(...Array.from({ length: 64 }, () => chat('twitch', long)));
  const names = state.participants.slice(-64).map((p) => p.displayName);
  assert.equal(new Set(names).size, 64);
  assert.ok(names.every((name) => name.length <= 128 && name.isWellFormed()));
});

test('account lookup keeps matching IDs separate across providers, QR and restored rows', () => {
  const state = {
    participants: [
      { displayName: 'QR', identity: 'id' },
      { displayName: 'Legacy', source: 'soop', identity: 'id', marbles: 3 },
    ],
    chatIds: [],
    donationIds: [],
    nextParticipantOrder: 2,
  };
  const join = (source, kind, eventId) => ({
    identity: 'id',
    displayName: source,
    kind,
    source,
    eventId,
    count: 1,
    cap: 5,
  });
  const admit = (...events) => admitEntries(state, events, 1, () => String(state.nextParticipantOrder));
  admit(join('twitch', 'chat', 'a'), join('chzzk', 'chat', 'b'), join('twitch', 'donation', 'c'));
  admit(join('chzzk', 'donation', 'd'), join('chzzk', 'donation', 'e'), join('twitch', 'chat', 'f'));
  assert.deepEqual(
    state.participants.map(({ displayName, marbles }) => [displayName, marbles ?? 1]),
    [
      ['QR', 1],
      ['Legacy', 3],
      ['twitch', 2],
      ['chzzk', 3],
    ]
  );
});
