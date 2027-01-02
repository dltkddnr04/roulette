const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { soopRoom, SoopReceipts, connectSoop } = loadTypeScriptModule('src/broadcast/server/soopStream.ts');
const { encodeSoopPacket, decodeSoopPacket } = loadTypeScriptModule('src/broadcast/server/soopProtocol.ts');
const { startSession } = loadTypeScriptModule('src/broadcast/server/session.ts');
const row = { id: 'owner', chat_ip: '10.11.12.13', chat_no: 42, chat_port: '8040', broad_no: '456', key: 'ticket' };

test('SOOP derives only bounded first-party endpoints', () => {
  assert.equal(soopRoom(row).url, 'wss://chat-0A0B0C0D.sooplive.com:8041/Websocket/owner');
  for (const invalid of [
    { id: 'x?y' },
    { chat_ip: '1.2.3.256' },
    { chat_ip: 'example.org' },
    { chat_port: 65535 },
    { chat_port: 80 },
    { chat_no: 0 },
    { key: '' },
  ]) {
    assert.equal(soopRoom({ ...row, ...invalid }), null);
  }
});

test('SOOP duplicate window is scoped to one broadcast and expires', () => {
  const cache = new SoopReceipts();
  const gift = { type: 'donation', eventId: 'same', amount: 5 };
  assert.ok(cache.accept('a', gift, 0));
  assert.equal(cache.accept('a', gift, 4999), null);
  assert.ok(cache.accept('b', gift, 4999));
  assert.ok(cache.accept('a', gift, 5000));
});

test('SOOP checks the join, heartbeats after login and releases on end', async (t) => {
  const socket = new EventTarget();
  const sent = [];
  socket.accept = () => {};
  socket.close = () => {};
  socket.send = (data) => sent.push(decodeSoopPacket(data).code);
  const emit = (code, fields) =>
    socket.dispatchEvent(new MessageEvent('message', { data: encodeSoopPacket(code, fields) }));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, url.includes('chatinfo') ? 'error' : 'manual');
    if (url.includes('chatinfo')) return Response.json({ result: 1, data: [row] });
    return { status: 101, webSocket: socket, headers: new Headers({ 'Sec-WebSocket-Protocol': 'chat' }) };
  });
  let pulse;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    assert.equal(ms, 60000);
    pulse = fn;
    return 42;
  });
  t.mock.method(globalThis, 'clearInterval', (id) => {
    if (id === 42) pulse = null;
  });
  const status = [];
  const options = {
    signal: new AbortController().signal,
    clientId: 'app',
    accessToken: 'access',
    onReady: () => status.push('ready'),
    onError: (e) => status.push(e),
  };
  const open = () => connectSoop(options, 'mock', new SoopReceipts());
  await open();
  emit(1);
  emit(2, ['43', 'owner']);
  assert.deepEqual(status, ['permission']);
  assert.equal(pulse, null);
  await open();
  emit(1);
  emit(65);
  pulse();
  emit(88);
  emit(65);
  assert.deepEqual(sent, [16, 2, 16, 2, 0]);
  assert.deepEqual(status, ['permission', 'ready', 'ended']);
  assert.equal(pulse, null);
});

test('offline SOOP session waits a minute, resumes with the same grant and cancels on shutdown', async (t) => {
  const controller = new AbortController();
  const attempts = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  startSession({
    signal: controller.signal,
    waitForBroadcast: true,
    login: async () => ({ clientId: 'app', accessToken: 'access' }),
    open: (opts) => attempts.push(opts),
    change: () => {},
  });
  await Promise.resolve();
  attempts[0].onError('ended');
  t.mock.timers.tick(59999);
  assert.equal(attempts.length, 1);
  t.mock.timers.tick(1);
  assert.equal(attempts.length, 2);
  attempts[1].onReady();
  attempts[1].onError('ended');
  controller.abort();
  t.mock.timers.tick(60000);
  assert.equal(attempts.length, 2);
});
