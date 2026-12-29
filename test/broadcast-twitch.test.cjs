const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { connectTwitch } = loadTypeScriptModule('src/broadcast/twitch.ts');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const token = { client_id: 'client', user_id: '123', expires_in: 3600, scopes: ['user:read:chat', 'bits:read'] };

function setup(t, options = {}) {
  const oldFetch = global.fetch;
  const oldSocket = global.WebSocket;
  const sockets = [];
  const requests = [];
  const events = [];
  const errors = [];
  let ready = 0;
  class Socket {
    constructor(url) {
      this.url = url;
      this.closed = false;
      sockets.push(this);
    }
    close() {
      this.closed = true;
    }
    frame(type, payload = {}, metadata = {}) {
      this.onmessage?.({ data: JSON.stringify({ metadata: { message_type: type, ...metadata }, payload }) });
    }
    welcome(id = 'session') {
      this.frame('session_welcome', { session: { id, keepalive_timeout_seconds: 10 } });
    }
  }
  global.WebSocket = Socket;
  global.fetch = async (url, init) => {
    requests.push({ url, init });
    if (options.fetch) return options.fetch(url, init);
    return url.includes('/validate') ? response(token) : response({}, 202);
  };
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    global.fetch = oldFetch;
    global.WebSocket = oldSocket;
  });
  connectTwitch({
    clientId: 'client',
    accessToken: 'secret',
    chat: true,
    donation: true,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
    onReady: () => ready++,
    onError: (error) => errors.push(error),
    ...options.connection,
  });
  return { sockets, requests, events, errors, controller, ready: () => ready };
}

function chatEvent(overrides = {}) {
  return {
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
      ...overrides,
    },
  };
}

function cheerEvent(overrides = {}) {
  return {
    subscription: { type: 'channel.cheer', version: '1', condition: { broadcaster_user_id: '123' } },
    event: {
      broadcaster_user_id: '123',
      is_anonymous: false,
      user_id: '456',
      user_name: 'Viewer',
      bits: 100,
      ...overrides,
    },
  };
}

test('validates, subscribes to selected events, filters and deduplicates notifications', async (t) => {
  const h = setup(t);
  await flush();
  assert.equal(h.requests[0].init.headers.Authorization, 'OAuth secret');
  assert.equal(h.sockets[0].url, 'wss://eventsub.wss.twitch.tv/ws');
  const socket = h.sockets[0];
  socket.welcome();
  await flush();
  assert.equal(h.ready(), 1);
  const subscriptions = h.requests.slice(1).map(({ init }) => JSON.parse(init.body));
  assert.deepEqual(
    subscriptions.map((s) => s.type),
    ['channel.chat.message', 'channel.cheer']
  );
  assert.deepEqual(subscriptions[0].condition, { broadcaster_user_id: '123', user_id: '123' });
  assert.deepEqual(subscriptions[1].transport, { method: 'websocket', session_id: 'session' });
  assert.equal(h.requests[1].init.headers.Authorization, 'Bearer secret');
  socket.frame('notification', chatEvent());
  socket.frame('notification', chatEvent());
  socket.frame('notification', chatEvent({ broadcaster_user_id: '999' }));
  socket.frame('notification', chatEvent({ message_id: 'other', source_broadcaster_user_id: '999' }));
  socket.frame('notification', cheerEvent(), { message_id: 'cheer-id' });
  socket.frame('notification', cheerEvent(), { message_id: 'cheer-id' });
  socket.frame('notification', cheerEvent({ is_anonymous: true }), { message_id: 'anon' });
  socket.frame('notification', cheerEvent({ bits: -1 }), { message_id: 'bad' });
  assert.deepEqual(h.events, [
    { type: 'chat', eventId: 'chat-id', userId: '456', displayName: 'Viewer', text: '!join' },
    { type: 'donation', eventId: 'cheer-id', userId: '456', displayName: 'Viewer', amount: 100 },
  ]);
  h.controller.abort();
  assert.equal(socket.closed, true);
  assert.deepEqual(h.errors, []);
});

test('handoff keeps the old socket until welcome and preserves deduplication', async (t) => {
  const h = setup(t);
  await flush();
  const old = h.sockets[0];
  old.welcome();
  await flush();
  old.frame('notification', chatEvent());
  old.frame('session_reconnect', { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv/ws?session=next' } });
  assert.equal(old.closed, false);
  const next = h.sockets[1];
  next.welcome('next');
  assert.equal(old.closed, true);
  next.frame('notification', chatEvent());
  assert.equal(h.events.length, 1);
  assert.equal(h.requests.length, 3);
  assert.equal(h.ready(), 1);
  const root = 'wss://eventsub.wss.twitch.tv?session=another';
  next.frame('session_reconnect', { session: { reconnect_url: root } });
  const latest = h.sockets[2];
  assert.equal(latest.url, root);
  latest.welcome('another');
  latest.frame('revocation', { subscription: { status: 'authorization_revoked' } });
  assert.deepEqual(h.errors, ['auth']);
  assert.equal(next.closed, true);
  assert.equal(latest.closed, true);
});

test('rejects invalid credentials and missing scopes before opening a socket', async (t) => {
  const h = setup(t, { fetch: async () => response({ ...token, scopes: ['user:read:chat'] }) });
  await flush();
  assert.deepEqual(h.errors, ['permission']);
  assert.equal(h.sockets.length, 0);
});

test('reports a denied subscription and closes the socket', async (t) => {
  const h = setup(t, { fetch: async (url) => (url.includes('/validate') ? response(token) : response({}, 403)) });
  await flush();
  h.sockets[0].welcome();
  await flush();
  assert.deepEqual(h.errors, ['permission']);
  assert.equal(h.sockets[0].closed, true);
});

test('rejects foreign reconnect URLs', async (t) => {
  const h = setup(t);
  await flush();
  h.sockets[0].welcome();
  await flush();
  h.sockets[0].frame('session_reconnect', { session: { reconnect_url: 'wss://example.com/ws' } });
  assert.deepEqual(h.errors, ['network']);
  assert.equal(h.sockets.length, 1);
});

test('aborting during validation prevents opening and reporting an error', async (t) => {
  let resolve;
  const h = setup(t, {
    fetch: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  h.controller.abort();
  resolve(response(token));
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.deepEqual(h.errors, []);
});
