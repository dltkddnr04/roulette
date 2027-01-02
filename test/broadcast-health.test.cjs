const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { connectTwitch } = loadTypeScriptModule('src/broadcast/providers/twitchStream.ts');
const { connectChzzk } = loadTypeScriptModule('src/broadcast/providers/chzzkStream.ts');
const { connectToonation } = loadTypeScriptModule('src/broadcast/providers/toonation.ts');
const flush = () => new Promise((resolve) => setImmediate(resolve));

class Socket extends EventTarget {
  sent = [];
  accept() {}
  close() {}
  send(frame) {
    this.sent.push(frame);
  }
  frame(data) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

function connection(t) {
  const abort = new AbortController();
  const events = [];
  const errors = [];
  let healthy = 0;
  let ready = 0;
  t.after(() => abort.abort());
  return {
    options: {
      chat: true,
      donation: true,
      signal: abort.signal,
      onEvent: (event) => events.push(event),
      onError: (reason) => errors.push(reason),
      onReady: () => ready++,
      onHealthy: () => healthy++,
    },
    events,
    errors,
    healthy: () => healthy,
    ready: () => ready,
  };
}

test('Twitch health requires a live keepalive or a validated notification', async (t) => {
  const h = connection(t);
  const socket = new Socket();
  const request = async (action) =>
    action === 'validate'
      ? { status: 200, data: { userId: '123', scopes: ['user:read:chat', 'bits:read'], expiresIn: 3600 } }
      : { status: 202, data: {} };
  const frame = (type, payload = {}, metadata = {}) =>
    socket.frame(JSON.stringify({ metadata: { message_type: type, ...metadata }, payload }));
  connectTwitch(h.options, request, async () => socket);
  await flush();
  frame('session_welcome', { session: { id: 'session', keepalive_timeout_seconds: 10 } });
  frame('session_keepalive', {}, { message_id: 'early' });
  assert.equal(h.healthy(), 0);
  await flush();
  assert.equal(h.ready(), 1);
  frame('session_keepalive');
  frame('notification', { subscription: {}, event: {} });
  assert.equal(h.healthy(), 0);
  frame('session_keepalive', {}, { message_id: 'keepalive-id' });
  assert.equal(h.healthy(), 1);
  frame('notification', {
    subscription: {
      type: 'channel.chat.message',
      version: '1',
      condition: { broadcaster_user_id: '123', user_id: '123' },
    },
    event: {
      broadcaster_user_id: '123',
      chatter_user_id: '456',
      chatter_user_name: 'Viewer',
      message_id: 'chat-id',
      message: { text: '!join' },
    },
  });
  assert.equal(h.healthy(), 2);
  assert.equal(h.events.length, 1);
  assert.deepEqual(h.errors, []);
});

test('CHZZK health follows subscribed channel events and negotiated pongs', async (t) => {
  const h = connection(t);
  const socket = new Socket();
  const event = (name, data) => socket.frame(`42${JSON.stringify([name, JSON.stringify(data)])}`);
  connectChzzk(
    h.options,
    async (action) => Response.json(action === 'session' ? { url: 'https://ssio08.nchat.naver.com?auth=token' } : {}),
    async () => socket
  );
  await flush();
  socket.frame('0{"sid":"engine","pingInterval":100,"pingTimeout":1000}');
  socket.frame('40');
  event('SYSTEM', { type: 'connected', data: { sessionKey: 'session' } });
  event('SYSTEM', { type: 'subscribed', data: { eventType: 'CHAT', channelId: 'channel' } });
  event('SYSTEM', { type: 'subscribed', data: { eventType: 'DONATION', channelId: 'channel' } });
  await flush();
  assert.equal(h.ready(), 1);
  socket.frame('3');
  event('CHAT', { channelId: 'wrong', senderChannelId: 'sender', profile: { nickname: 'Viewer' }, content: '!join' });
  assert.equal(h.healthy(), 0);
  event('CHAT', {
    channelId: 'channel',
    senderChannelId: 'sender',
    profile: { nickname: 'Viewer' },
    content: '!join',
    messageTime: 1700000000000,
  });
  assert.equal(h.healthy(), 1);
  assert.equal(h.events[0].eventId, 'chat-channel-1700000000000');
  await new Promise((resolve) => setTimeout(resolve, 125));
  assert.ok(socket.sent.includes('2'));
  socket.frame('3');
  assert.equal(h.healthy(), 2);
  assert.deepEqual(h.errors, []);
});

test('Toonation ignores unsolicited pongs and invalid alerts for health', async (t) => {
  const h = connection(t);
  const socket = new Socket();
  void connectToonation(
    h.options,
    async () => socket,
    async () => Response.json({ url: 'wss://ws.toon.at/session' })
  );
  await flush();
  assert.equal(h.ready(), 1);
  socket.frame('#pong');
  socket.frame('{"code":100}');
  assert.equal(h.healthy(), 0);
  socket.frame(
    JSON.stringify({ code: 101, content: { account: '123', name: 'Viewer', amount: 2000, donation_id: 1 } })
  );
  assert.equal(h.healthy(), 1);
  assert.equal(h.events.length, 1);
  assert.deepEqual(h.errors, []);
});
