const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { HybridReceiver } = loadTypeScriptModule('src/broadcast/server/hybrid.ts');
const { RoomStreams } = loadTypeScriptModule('src/broadcast/server/room.ts');
const { parsePacket } = loadTypeScriptModule('src/broadcast/directProtocol.ts');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const id = 'b'.repeat(32),
  epoch = 'a'.repeat(32),
  secret = 'x'.repeat(43);
const settings = { chat: true, donation: true, multiply: false, step: 1000, cap: 5, commands: '!join' };

test('only a current health proof releases a live leg after queue commit', async (t) => {
  const legs = [],
    received = [];
  const barrier = Promise.withResolvers();
  const hybrid = new HybridReceiver(
    'toonation',
    async () => ({}),
    (event) => received.push(event),
    () => barrier.promise,
    (_, leg) => {
      legs.push(leg);
    }
  );
  t.after(() => hybrid.stop());
  hybrid.visibility(1, true);
  await tick();
  const [first] = legs;
  assert.equal(hybrid.serverOwns, false);
  first.onReady();
  first.onEvent(1);
  assert.equal(hybrid.serverOwns, true);
  hybrid.visibility(2, false);
  const releasing = hybrid.healthy(2);
  hybrid.visibility(3, true);
  barrier.resolve();
  await releasing;
  await hybrid.healthy(2);
  assert.equal(first.signal.aborted, false);
  hybrid.visibility(4, false);
  hybrid.visibility(2, true);
  await hybrid.healthy(4);
  assert.equal(first.signal.aborted, true);
  assert.equal(hybrid.serverOwns, false);
  hybrid.visibility(5, true);
  await tick();
  first.onReady();
  first.onEvent(2);
  assert.equal(hybrid.serverOwns, false);
  legs[1].onReady();
  legs[1].onEvent(3);
  hybrid.watchdog(false);
  assert.equal(legs[1].signal.aborted, true);
  assert.deepEqual(received, [1, 3]);
});
test('rapid return aborts even an unresolved grant and malformed probes are ignored', async () => {
  const grant = Promise.withResolvers();
  let opens = 0;
  const hybrid = new HybridReceiver(
    'chzzk',
    () => grant.promise,
    () => {},
    async () => {},
    () => opens++
  );
  hybrid.visibility(1, true);
  hybrid.visibility(2, false);
  grant.resolve({});
  await tick();
  assert.equal(opens, 0);
  for (const serial of [0, -1, 1.1, Infinity, '2']) assert.equal(parsePacket({ op: 'healthy', serial }), null);
  assert.equal(parsePacket({ op: 'visibility', serial: 1, hidden: 'false' }), null);
});
test('Twitch validate after hibernation reuses the browser epoch and coalesces grant redemption', async (t) => {
  const notices = [];
  const streams = new RoomStreams(id, {}, {}, (n) => notices.push(n));
  t.after(() => streams.dispose());
  streams.wake(JSON.stringify([['!join'], [['twitch', id, epoch, secret, 0, settings]]]));
  const link = streams.links.get('twitch');
  const redeem = t.mock.method(streams, 'redeem', async () => ({ accessToken: 'fixture', clientId: 'fixture' }));
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ user_id: '23', client_id: 'fixture', expires_in: 3600, scopes: ['user:read:chat', 'bits:read'] })
  );
  streams.control({
    action: 'direct',
    source: 'twitch',
    id,
    epoch,
    packet: { op: 'rpc', method: 'validate', seq: 7, data: {} },
  });
  await streams.acquire('twitch', link);
  await tick();
  assert.equal(redeem.mock.callCount(), 1);
  assert.equal(notices.length, 1);
  assert.deepEqual([notices[0].op, notices[0].epoch, notices[0].seq, notices[0].status], ['result', epoch, 7, 200]);
});
test('failed remember preserves room-scoped recovery without exposing the overlay', async (t) => {
  const records = new Map();
  const temporary = {
    put: async (k, _s, v) => records.set(k, v),
    get: async (k) => records.get(k),
    delete: async (k) => records.delete(k),
  };
  const env = {
    BROADCAST_VAULT: {
      getByName: () => ({
        remember: async () => {
          throw Error('unavailable');
        },
        forget: async () => {},
      }),
    },
  };
  const create = () =>
    new RoomStreams(
      id,
      env,
      {},
      () => {},
      () => {},
      temporary
    );
  const first = create();
  const url = 'https://toon.at/widget/alertbox/fixture';
  const link = {
    id,
    settings: { ...settings, chat: false },
    status: 'live',
    sleepingEpoch: epoch,
    controller: new AbortController(),
  };
  first.links.set('toonation', link);
  await first.stage('toonation', link, url);
  await assert.rejects(first.request('toonation', 'remember', 'https://example.test', { id }));
  const saved = first.snapshot();
  assert.ok(!saved.includes(url));
  const next = create();
  next.wake(saved);
  t.after(() => next.dispose());
  const grant = await next.acquire('toonation', next.links.get('toonation'));
  assert.equal(grant.accessToken, url);
  next.dispose();
  assert.equal(records.size, 0);
});

test('three private hibernation records preserve independent settings, including Korean commands', () => {
  const streams = new RoomStreams(id, {}, {}, () => {});
  const commands = '!참여,'.repeat(30);
  const entries = ['chzzk', 'twitch', 'toonation'].map((s, i) => [
    s,
    String(i).repeat(32),
    epoch,
    secret,
    0,
    {
      chat: s !== 'toonation',
      donation: true,
      includeVideo: i === 1,
      multiply: true,
      step: 1000,
      cap: 3 + i,
      wonPerUnit: i === 1 ? 10 : 1,
      notifications: true,
      participation: { chat: false, donation: i !== 1 },
    },
  ]);
  streams.wake(JSON.stringify([[commands], entries]));
  const data = streams.snapshot();
  const next = new RoomStreams(id, {}, {}, () => {});
  next.wake(data);
  assert.equal(next.snapshot(), data);
  assert.ok(data.length * 2 < 1700);
  for (const [source, , , , , rules] of entries)
    assert.deepEqual(next.links.get(source).settings, { ...rules, commands });
  streams.dispose();
  next.dispose();
});
