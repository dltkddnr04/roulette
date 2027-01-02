const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { BroadcastHost } = loadTypeScriptModule('src/broadcast/host.ts');
const { RoomStreams } = loadTypeScriptModule('src/broadcast/server/room.ts');
const { parseRoomClientMessage, parseRoomServerMessage } = loadTypeScriptModule('src/sharedRoomProtocol.ts');

const overlay = 'https://toon.at/widget/alertbox/sample-key';
const tab = 'b'.repeat(32);
const rules = { chat: false, donation: true, multiply: false, step: 1000, cap: 100 };
function timers(t) {
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const key = Symbol();
    timers.set(key, { fn, delay });
    return key;
  });
  t.mock.method(globalThis, 'clearTimeout', (key) => timers.delete(key));
  return {
    count: (ms) => [...timers.values()].filter((time) => time.delay === ms).length,
    run(ms) {
      const match = [...timers].find(([, time]) => time.delay === ms);
      assert.ok(match, `Missing ${ms}ms timer`);
      timers.delete(match[0]);
      match[1].fn();
    },
    timers,
  };
}

function client(t) {
  const clock = timers(t);
  const frames = [];
  const room = new EventTarget();
  room.status = 'connected';
  room.streamRequest = async () => new Response(null, { status: 204 });
  room.controlStream = (message) => {
    if (room.status !== 'connected') return false;
    frames.push(message);
    return true;
  };
  const host = new BroadcastHost(room);
  t.after(() => host.dispose());
  const emit = (detail) => room.dispatchEvent(new CustomEvent('room', { detail }));
  const change = (status) => {
    room.status = status;
    emit({ type: 'connection', status });
  };
  const status = () => host.snapshot().connections.toonation.status;
  return { clock, frames, host, room, emit, change, status };
}

test('the client reconciles acknowledged links on clock sync without replaying overlay URLs', (t) => {
  const { clock, frames, host, emit, change, status } = client(t);
  host.connect('toonation', '   ');
  assert.equal(status(), 'overlay');
  assert.equal(frames.length, 0);
  host.connect('toonation', overlay);
  const { id } = frames[0];
  assert.equal(status(), 'connecting');
  assert.equal(clock.count(15000), 1);
  emit({ type: 'broadcast.sync', ids: [] });
  assert.equal(status(), 'connecting');
  emit({ type: 'broadcast.status', id, source: 'toonation', status: 'live' });
  assert.equal(clock.timers.size, 0);
  change('reconnecting');
  assert.equal(status(), 'retrying');
  change('connected');
  assert.equal(frames.at(-1).action, 'resume');
  assert.ok(!JSON.stringify(frames.slice(1)).includes(overlay));
  assert.ok(!JSON.stringify(host.snapshot()).includes(overlay));
  emit({ type: 'broadcast.status', id, source: 'toonation', status: 'live' });
  emit({ type: 'broadcast.sync', ids: [id] });
  assert.equal(status(), 'live');
  emit({ type: 'broadcast.sync', ids: [] });
  assert.equal(status(), 'network');
  emit({ type: 'broadcast.status', id, source: 'toonation', status: 'live' });
  assert.equal(status(), 'network');
});

test('an interrupted status check finishes after reconnection only for a pending switch-on', async (t) => {
  const { host, room, emit, change } = client(t);
  const lookup = t.mock.method(globalThis, 'fetch', async () => Response.json({ available: ['toonation'], saved: [] }));
  room.currentSnapshot = { mode: 'broadcast' };
  const activation = host.activate();
  change('reconnecting');
  await activation;
  assert.equal(host.snapshot().activation, 'waiting');
  change('connected');
  await new Promise(setImmediate);
  assert.equal(host.snapshot().activation, 'ready');
  assert.equal(host.snapshot().setup, true);
  assert.equal(lookup.mock.callCount(), 2);
  const another = host.activate();
  change('reconnecting');
  await another;
  room.currentSnapshot = { mode: 'standby' };
  change('connected');
  emit({ type: 'snapshot', snapshot: room.currentSnapshot });
  await new Promise(setImmediate);
  assert.equal(host.snapshot().activation, 'idle');
  assert.equal(host.snapshot().setup, false);
  assert.equal(lookup.mock.callCount(), 3);
});

test('a paused link takes the latest notification setting without another login', async (t) => {
  const { host, room, frames, emit } = client(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ available: ['toonation'], saved: [] }));
  room.currentSnapshot = { mode: 'broadcast' };
  host.connect('toonation', overlay);
  const { id, settings } = frames[0];
  assert.equal(settings.notifications, true);
  emit({ type: 'broadcast.status', id, source: 'toonation', status: 'live' });
  room.currentSnapshot = { mode: 'standby' };
  emit({ type: 'snapshot', snapshot: room.currentSnapshot });
  host.setNotifications(false);
  assert.equal(frames.length, 1);
  room.currentSnapshot = { mode: 'broadcast' };
  await host.activate();
  assert.equal(frames.length, 2);
  assert.equal(frames[1].id, id);
  assert.equal(frames[1].action, 'configure');
  assert.deepEqual(frames[1].settings, { ...settings, notifications: false });
  assert.equal(frames[1].overlay, undefined);
  host.setNotifications(true);
  assert.deepEqual(frames.at(-1).settings, settings);
});

test('pausing entries does not change the subscription or lose the preferred rules on resume', (t) => {
  const { frames, host, emit, change, status } = client(t);
  host.connect('toonation', overlay);
  const { id } = frames[0];
  const live = () => emit({ type: 'broadcast.status', id, source: 'toonation', status: 'live' });
  live();
  host.configure({ donation: false });
  const off = frames.at(-1);
  assert.equal(off.action, 'configure');
  assert.equal(off.id, id);
  assert.equal(off.settings.donation, true);
  assert.deepEqual(off.settings.participation, { chat: false, donation: false });
  change('reconnecting');
  change('connected');
  assert.deepEqual(frames.at(-1), { ...off, action: 'resume' });
  live();
  host.configure({ donation: true });
  assert.deepEqual(frames.at(-1).settings, frames[0].settings);
  assert.equal(status(), 'live');
  assert.equal(frames.filter((message) => message.overlay).length, 1);
});

test('rule changes during HTTP restoration reach the server only after its first socket status', (t) => {
  const { frames, host, room, emit } = client(t);
  let request;
  room.currentSnapshot = { mode: 'broadcast' };
  room.streamRequest = async (source, action, body) => {
    assert.equal(source, 'toonation');
    assert.equal(action, 'restore');
    request = body;
    return new Response(null, { status: 204 });
  };
  host.connect('toonation', '', true);
  host.configure({ step: 3000 });
  host.configure({ donation: false });
  assert.equal(request.settings.step, 1000);
  assert.equal(frames.length, 0);
  const status = (status) => emit({ type: 'broadcast.status', source: 'toonation', id: request.id, status });
  status('connecting');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].action, 'configure');
  assert.equal(frames[0].settings.step, 3000);
  assert.equal(frames[0].settings.participation.donation, false);
  status('live');
  status('network');
  assert.equal(frames.length, 1);
  assert.equal(host.snapshot().setup, false);
});

test('unacknowledged starts and stops during a reconnect cannot leave hidden streams', (t) => {
  const { clock, frames, host, change, status } = client(t);
  host.connect('toonation', overlay);
  clock.run(15000);
  assert.equal(status(), 'network');
  assert.equal(frames[1].action, 'stop');
  assert.equal(frames[1].id, frames[0].id);
  host.connect('toonation', overlay);
  change('reconnecting');
  host.disconnect('toonation');
  change('connected');
  assert.equal(frames[3].action, 'stop');
  assert.equal(frames[3].id, frames[2].id);
  assert.equal(status(), 'idle');
  assert.equal(clock.timers.size, 0);
});

test('host controls are bounded and strip unused fields, and status sync contains only valid handles', () => {
  const start = {
    type: 'host.broadcast',
    id: tab,
    source: 'toonation',
    action: 'start',
    settings: { ...rules, commands: '!join' },
    overlay,
  };
  assert.deepEqual(
    parseRoomClientMessage({ ...start, accessToken: 'untrusted', settings: { ...start.settings, amount: 100 } }),
    start
  );
  const paused = { ...start, settings: { ...start.settings, participation: { chat: false, donation: false } } };
  assert.deepEqual(parseRoomClientMessage(paused), paused);
  for (const wonPerUnit of [0.01, 1, 2.5, 10, 1000000]) {
    const message = { ...start, settings: { ...start.settings, wonPerUnit } };
    assert.deepEqual(parseRoomClientMessage(message), message);
  }
  for (const patch of [
    { participation: { chat: true, donation: true } },
    { participation: { chat: false } },
    { participation: { chat: false, donation: 'true' } },
    { notifications: 'true' },
    { notifications: null },
    { participation: null },
    { step: 0 },
    { cap: 1001 },
    { step: 1.1 },
    { wonPerUnit: 0 },
    { wonPerUnit: -1 },
    { wonPerUnit: 0.001 },
    { wonPerUnit: 1000001 },
    { wonPerUnit: '10' },
    { wonPerUnit: null },
    { chat: true },
    { commands: 'x\n' },
    { commands: 'x'.repeat(121) },
  ])
    assert.equal(parseRoomClientMessage({ ...start, settings: { ...start.settings, ...patch } }), null);
  assert.equal(parseRoomClientMessage({ ...start, source: 'twitch' }), null);
  assert.equal(parseRoomClientMessage({ ...start, source: 'constructor' }), null);
  assert.equal(parseRoomClientMessage({ ...start, overlay: 'x'.repeat(1025) }), null);
  const pong = { type: 'pong', id: 'ping-a', serverTime: 100, clientSentAt: 91, streamIds: [tab] };
  assert.deepEqual(parseRoomServerMessage(pong), pong);
  assert.equal(parseRoomServerMessage({ ...pong, streamIds: ['bad-id'] }), null);
  assert.equal(parseRoomServerMessage({ ...pong, streamIds: Array(20).fill(tab) }), null);
  assert.equal(
    parseRoomServerMessage({ type: 'broadcast.status', source: 'twitch', id: tab, status: 'provider error raw' }),
    null
  );
});

test('host activity accepts bounded, normalized notices and cannot be submitted by a viewer', () => {
  const join = { kind: 'join', source: 'chzzk', displayName: 'A' };
  const donation = { kind: 'donation', source: 'twitch', displayName: 'B', amount: 50, marbles: 0 };
  const valid = { type: 'broadcast.activity', items: [join, donation] };
  assert.deepEqual(parseRoomServerMessage(valid), valid);
  assert.equal(parseRoomClientMessage(valid), null);
  for (const items of [
    [],
    Array(65).fill(join),
    [null],
    [{ ...join, displayName: '' }],
    [{ ...join, source: 'unknown' }],
    [{ ...join, kind: 'unknown' }],
    [{ ...donation, amount: 0 }],
    [{ ...donation, amount: Number.MAX_SAFE_INTEGER + 1 }],
    [{ ...donation, marbles: -1 }],
    [{ ...donation, marbles: 1.5 }],
    [{ ...donation, marbles: 1001 }],
  ])
    assert.equal(parseRoomServerMessage({ ...valid, items }), null);
});

function server(t) {
  const clock = timers(t);
  const notices = [];
  const env = { TWITCH_CLIENT_ID: 'example' };
  const target = { roomCode: 'ABCDEFGHJK', status: 'connected', currentSnapshot: { status: 'open' } };
  const streams = new RoomStreams(tab, env, target, (notice) => notices.push(notice));
  t.after(() => streams.dispose());
  return { streams, notices, clock, env };
}

test('a late HTTP restore cannot reopen a link after a socket stop', async (t) => {
  const { streams, env } = server(t);
  env.BROADCAST_VAULT = {};
  streams.control({ action: 'stop', source: 'toonation', id: tab });
  const response = await streams.request('toonation', 'restore', 'https://roulette.example', {
    id: tab,
    proof: 'a'.repeat(43),
    settings: { ...rules, commands: '!join' },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(streams.activeIds(), []);
});

test('login attempts are bounded and an interrupted host cannot exchange a pending grant', async (t) => {
  const { streams, clock } = server(t);
  const origin = 'https://roulette.example';
  const request = () => streams.request('twitch', 'authorize', origin, { id: tab, chat: true, donation: true });
  for (let i = 0; i < 12; i++) assert.equal((await request()).status, 200);
  assert.equal((await request()).status, 429);
  assert.equal(clock.count(300000), 1);
  let retired = false;
  streams.disconnected(() => {
    retired = true;
    streams.dispose();
  });
  assert.equal(retired, true);
  assert.equal(clock.timers.size, 0);
  assert.equal((await request()).status, 404);
});

test('queue saturation coalesces host warnings and clearing drops all pending callbacks', (t) => {
  const { streams, clock, notices } = server(t);
  const submit = () =>
    streams.queue.receive(
      'toonation',
      { type: 'donation', userId: 'viewer', displayName: 'Someone', eventId: 'donation', amount: 3000 },
      rules,
      []
    );
  for (let i = 0; i < 1200; i++) submit();
  assert.equal(clock.count(200), 1);
  assert.equal(notices.length, 0);
  clock.run(200);
  assert.deepEqual(notices, [{ type: 'broadcast.warning', limited: 200, failed: true }]);
  submit();
  streams.clear();
  assert.equal(clock.timers.size, 0);
});

test('idle direct links leave no server timer and expire only after disconnect grace', async (t) => {
  const { streams, clock, notices } = server(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{"payload":"fake-session"}'));
  const base = { type: 'host.broadcast', source: 'toonation', id: tab };
  streams.control({ ...base, action: 'start', overlay, settings: { ...rules, commands: '' } });
  await new Promise((resolve) => setImmediate(resolve));
  const open = notices.at(-1);
  assert.equal(open.op, 'open');
  assert.deepEqual(parseRoomServerMessage(open), open);
  const ready = { ...base, action: 'direct', epoch: open.epoch, packet: { op: 'ready' } };
  streams.control({ ...ready, epoch: 'a'.repeat(32) });
  assert.equal(notices.at(-1).op, 'open');
  streams.control(parseRoomClientMessage(ready));
  assert.equal(notices.at(-1).op, 'open');
  assert.equal(fetch.mock.callCount(), 0);
  streams.control({ ...ready, packet: { op: 'rpc', method: 'socket', seq: 1, data: {} } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notices.at(-1).status, 200);
  streams.control(ready);
  assert.equal(notices.at(-1).status, 'live');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(clock.timers.size, 0);
  const retire = () => streams.dispose();
  streams.disconnected(retire);
  assert.equal(clock.count(10000), 1);
  streams.connected();
  assert.equal(clock.timers.size, 0);
  streams.disconnected(retire);
  clock.run(10000);
  assert.deepEqual(streams.activeIds(), []);
  assert.equal(clock.timers.size, 0);
});

test('a sleeping room accepts only the previous live receiver without opening another socket', (t) => {
  const { streams, clock, notices } = server(t);
  const source = 'toonation',
    epoch = 'a'.repeat(32);
  const saved = JSON.stringify([['!join'], [[source, tab, epoch, 'x'.repeat(43), 0, rules]]]);
  streams.wake(saved);
  assert.deepEqual(streams.activeIds(), [tab]);
  assert.equal(streams.snapshot(), saved);
  const received = [];
  t.mock.method(streams.queue, 'receive', (...args) => received.push(args));
  const event = { type: 'donation', userId: '123', displayName: 'User', eventId: 'receipt:1', amount: 1000 };
  const frame = { type: 'host.broadcast', id: tab, source, action: 'direct', epoch, packet: { op: 'event', event } };
  streams.control({ ...frame, epoch: tab });
  assert.equal(received.length, 0);
  streams.control(parseRoomClientMessage(frame));
  assert.deepEqual(received[0][1], event);
  assert.equal(clock.timers.size, 0);
  assert.deepEqual(notices, []);
  for (const amount of [0, NaN, 1.5, '100', 1e10])
    assert.equal(parseRoomClientMessage({ ...frame, packet: { op: 'event', event: { ...event, amount } } }), null);
});
