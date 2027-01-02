const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { connectChzzk } = loadTypeScriptModule('src/broadcast/providers/chzzkStream.ts');
const { upgradeSocket } = require('./broadcast-transport.cjs');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function setup(t, config = {}) {
  const previous = global.fetch;
  const sockets = [];
  const requests = [];
  const events = [];
  const errors = [];
  let ready = 0;
  class Socket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(value) {
      this.sent.push(value);
    }
    close() {
      this.closed = true;
    }
    accept() {
      assert.equal(this.listening, true);
      this.accepted = true;
    }
    addEventListener(type, listener) {
      if (type === 'message') this.listening = true;
      super.addEventListener(type, listener);
    }
    frame(data) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
    event(name, data, stringify = true) {
      this.frame(`42${JSON.stringify([name, stringify ? JSON.stringify(data) : data])}`);
    }
    start(sessionKey = 'session-key') {
      this.frame('0{"sid":"engine-id","pingInterval":25000,"pingTimeout":5000}');
      this.frame('40');
      this.event('SYSTEM', { type: 'connected', data: { sessionKey } });
    }
  }
  global.fetch = async (url, init) => {
    assert.equal(init.headers.Upgrade, 'websocket');
    assert.equal(init.redirect, 'manual');
    if (config.upgrade) return config.upgrade(url, init);
    return { status: 101, webSocket: new Socket(url) };
  };
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    global.fetch = previous;
  });
  const api = async (action, data, signal) => {
    requests.push({ action, data, signal });
    if (config.api) return config.api(action, data, signal);
    return action === 'session'
      ? response({ url: 'https://ssio08.nchat.naver.com:443?auth=token' })
      : response({}, 204);
  };
  connectChzzk(
    {
      accessToken: 'secret',
      clientId: 'client',
      chat: true,
      donation: true,
      signal: controller.signal,
      onEvent: (event) => events.push(event),
      onReady: () => ready++,
      onError: (error) => errors.push(error),
      ...config.options,
    },
    api,
    upgradeSocket
  );
  return { sockets, requests, events, errors, controller, ready: () => ready };
}

test('opens the authorized websocket, subscribes and forwards identified events', async (t) => {
  const h = setup(t);
  await flush();
  const socket = h.sockets[0];
  const url = new URL(socket.url);
  assert.equal(url.protocol, 'https:');
  assert.equal(socket.accepted, true);
  assert.equal(url.hostname, 'ssio08.nchat.naver.com');
  assert.equal(url.pathname, '/socket.io/');
  assert.equal(url.searchParams.get('auth'), 'token');
  assert.equal(url.searchParams.get('EIO'), '3');
  assert.equal(url.searchParams.get('transport'), 'websocket');
  socket.start();
  await flush();
  assert.deepEqual(
    h.requests.slice(1).map(({ data }) => data),
    [
      { sessionKey: 'session-key', event: 'chat' },
      { sessionKey: 'session-key', event: 'donation' },
    ]
  );
  assert.equal(h.ready(), 0);
  socket.event('SYSTEM', { type: 'subscribed', data: { eventType: 'CHAT', channelId: 'channel' } });
  socket.event('SYSTEM', { type: 'subscribed', data: { eventType: 'DONATION', channelId: 'channel' } }, false);
  assert.equal(h.ready(), 1);
  const chat = {
    channelId: 'channel',
    senderChannelId: 'viewer',
    profile: { nickname: 'Viewer' },
    content: '!join',
    messageTime: 123,
  };
  socket.event('CHAT', chat);
  socket.event('CHAT', chat);
  socket.event('CHAT', { ...chat, channelId: 'other' });
  socket.event('DONATION', {
    channelId: 'channel',
    donatorChannelId: 'viewer',
    donatorNickname: 'Viewer',
    payAmount: '1000',
  });
  socket.event('DONATION', { channelId: 'channel', donatorNickname: 'Anonymous', payAmount: '1000' });
  socket.event('DONATION', {
    channelId: 'channel',
    donatorChannelId: 'viewer',
    donatorNickname: 'Viewer',
    payAmount: '-1',
  });
  assert.equal(h.events.length, 2);
  assert.equal(h.events[0].text, '!join');
  assert.equal(h.events[1].amount, 1000);
  assert.notEqual(h.events[0].eventId, h.events[1].eventId);
  h.controller.abort();
  assert.equal(socket.closed, true);
  assert.equal(h.requests[0].signal.aborted, true);
  assert.deepEqual(h.errors, []);
});

test('opaque session keys survive subscription, while unknown or anonymous gifts are ignored', async (t) => {
  const h = setup(t, { options: { chat: false, includeVideo: () => true } });
  await flush();
  const socket = h.sockets[0];
  socket.start('key+value/a==');
  await flush();
  assert.equal(h.requests.at(-1).data.sessionKey, 'key+value/a==');
  socket.event('SYSTEM', { type: 'subscribed', data: { eventType: 'DONATION', channelId: 'owner' } });
  const event = {
    channelId: 'owner',
    donationType: 'VIDEO',
    donatorChannelId: 'viewer',
    donatorNickname: 'Viewer',
    payAmount: 2300,
  };
  socket.event('DONATION', event);
  for (const invalid of [
    { donationType: 'UNKNOWN' },
    { donatorChannelId: 'anonymous' },
    { payAmount: 2.5 },
    { payAmount: '1e3' },
  ])
    socket.event('DONATION', { ...event, ...invalid });
  assert.deepEqual(
    h.events.map((item) => item.amount),
    [2300]
  );
});

test('rejects unsafe session URLs', async (t) => {
  const h = setup(t, { api: async () => response({ url: 'https://nchat.naver.com.evil.test?auth=token' }) });
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.deepEqual(h.errors, ['unavailable']);
});

test('reports authorization failures and revocation', async (t) => {
  const h = setup(t, {
    api: async (action) =>
      action === 'session' ? response({ url: 'https://ssio08.nchat.naver.com?auth=token' }) : response({}, 401),
  });
  await flush();
  h.sockets[0].start();
  await flush();
  assert.deepEqual(h.errors, ['auth']);
  assert.equal(h.sockets[0].closed, true);
});

test('revoked subscriptions fail and close the socket', async (t) => {
  const h = setup(t, { options: { donation: false } });
  await flush();
  h.sockets[0].start();
  await flush();
  h.sockets[0].event('SYSTEM', { type: 'subscribed', data: { eventType: 'CHAT', channelId: 'channel' } });
  assert.equal(h.ready(), 1);
  h.sockets[0].event('SYSTEM', { type: 'revoked', data: { eventType: 'CHAT', channelId: 'channel' } });
  assert.deepEqual(h.errors, ['permission']);
  assert.equal(h.sockets[0].closed, true);
});

test('sends Engine.IO 3 pings and reports missing pongs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = setup(t);
  await flush();
  const socket = h.sockets[0];
  socket.frame('0{"sid":"engine-id","pingInterval":100,"pingTimeout":100}');
  t.mock.timers.tick(99);
  assert.deepEqual(socket.sent, []);
  t.mock.timers.tick(1);
  assert.deepEqual(socket.sent, ['2']);
  t.mock.timers.tick(30);
  socket.frame('3');
  t.mock.timers.tick(100);
  assert.deepEqual(socket.sent, ['2', '2']);
  t.mock.timers.tick(99);
  assert.deepEqual(h.errors, []);
  t.mock.timers.tick(1);
  assert.deepEqual(h.errors, ['network']);
  assert.equal(socket.closed, true);
});

test('aborting an outstanding session prevents opening the socket', async (t) => {
  let resolve;
  const h = setup(t, {
    api: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  h.controller.abort();
  resolve(response({ url: 'https://ssio08.nchat.naver.com?auth=token' }));
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.deepEqual(h.errors, []);
});

test('rejects redirect upgrades without following them', async (t) => {
  const h = setup(t, { upgrade: () => ({ status: 302 }) });
  await flush();
  assert.deepEqual(h.errors, ['network']);
  assert.equal(h.sockets.length, 0);
});

test('closes a late upgrade on abort before accepting it', async (t) => {
  let finish;
  const h = setup(t, {
    upgrade: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  await flush();
  const late = {
    accepted: false,
    closed: false,
    accept() {
      this.accepted = true;
    },
    close() {
      this.closed = true;
    },
  };
  h.controller.abort();
  finish({ status: 101, webSocket: late });
  await flush();
  assert.equal(late.closed, true);
  assert.equal(late.accepted, false);
  assert.deepEqual(h.errors, []);
});

test('rejects oversized socket frames', async (t) => {
  const h = setup(t);
  await flush();
  h.sockets[0].frame('x'.repeat(65_537));
  assert.deepEqual(h.errors, ['network']);
  assert.equal(h.sockets[0].closed, true);
});

test('an unsolicited pong cannot postpone the negotiated heartbeat', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = setup(t);
  await flush();
  const socket = h.sockets[0];
  socket.frame('0{"sid":"engine-id","pingInterval":100,"pingTimeout":100}');
  t.mock.timers.tick(90);
  socket.frame('3');
  t.mock.timers.tick(10);
  assert.deepEqual(socket.sent, ['2']);
  t.mock.timers.tick(100);
  assert.deepEqual(h.errors, ['network']);
});

test('only live CHZZK donations enter the receipt cache, with video evaluated at delivery', async (t) => {
  let video = false;
  const h = setup(t, { options: { chat: false, includeVideo: () => video } });
  await flush();
  const socket = h.sockets[0];
  socket.start('key');
  await flush();
  socket.event('SYSTEM', { type: 'subscribed', data: { eventType: 'DONATION', channelId: 'owner' } });
  const send = (extra) =>
    socket.event('DONATION', {
      channelId: 'owner',
      donatorChannelId: 'viewer',
      donatorNickname: 'Viewer',
      payAmount: 1000,
      donationType: 'CHAT',
      donationText: '영상 테스트 replay',
      ...extra,
    });
  send({ donationType: 'VIDEO', donationId: 'v' });
  send({ donationId: 'a' });
  send({ donationId: 'a' });
  assert.equal(h.events.length, 1);
  video = true;
  for (const flag of ['test', 'isTest', 'replay', 'isReplay', 'is_test', 'is_replay']) {
    send({ [flag]: true });
    send({ [flag]: '1', donationType: 'VIDEO', donationId: 'v' });
  }
  send({ donationType: 'VIDEO', donationId: 'v', payAmount: 2000 });
  send({ donationType: 'VIDEO', donationId: 'v', payAmount: 2000 });
  video = false;
  send({ donationType: 'VIDEO' });
  send({ donationId: 'b', isTest: false, isReplay: '0' });
  assert.deepEqual(
    h.events.map((e) => e.amount),
    [1000, 2000, 1000]
  );
});
