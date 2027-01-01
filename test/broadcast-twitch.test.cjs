const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { connectTwitch } = loadTypeScriptModule('src/broadcast/server/twitchStream.ts');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = (data, status = 200) => Response.json(data, { status });
const token = { client_id: 'client', user_id: '123', expires_in: 3600, scopes: ['user:read:chat', 'bits:read'] };

function setup(t, options = {}) {
  const oldFetch = global.fetch;
  const sockets = [];
  const requests = [];
  const events = [];
  const errors = [];
  let ready = 0;
  class Socket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.closed = false;
      sockets.push(this);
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
    frame(type, payload = {}, metadata = {}) {
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ metadata: { message_type: type, ...metadata }, payload }),
        })
      );
    }
    welcome(id = 'session') {
      this.frame('session_welcome', { session: { id, keepalive_timeout_seconds: 10 } });
    }
  }
  global.fetch = async (url, init) => {
    requests.push({ url, init });
    if (init.headers?.Upgrade === 'websocket') {
      const upgrade = options.upgrade?.(url, init);
      if (upgrade) return upgrade;
      return { status: 101, webSocket: new Socket(url) };
    }
    if (options.fetch) return options.fetch(url, init);
    return url.includes('/validate') ? response(token) : response({}, 202);
  };
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    global.fetch = oldFetch;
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
  assert.equal(h.sockets[0].url, 'https://eventsub.wss.twitch.tv/ws');
  assert.equal(h.sockets[0].accepted, true);
  assert.equal(h.requests[1].init.redirect, 'manual');
  const socket = h.sockets[0];
  socket.welcome();
  await flush();
  assert.equal(h.ready(), 1);
  const subscriptions = h.requests
    .filter(({ init }) => init.method === 'POST')
    .map(({ init }) => JSON.parse(init.body));
  assert.deepEqual(
    subscriptions.map((s) => s.type),
    ['channel.chat.message', 'channel.cheer']
  );
  assert.deepEqual(subscriptions[0].condition, { broadcaster_user_id: '123', user_id: '123' });
  assert.deepEqual(subscriptions[1].transport, { method: 'websocket', session_id: 'session' });
  assert.equal(h.requests[2].init.headers.Authorization, 'Bearer secret');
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
  await flush();
  const next = h.sockets[1];
  old.frame('session_reconnect', { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv/ws?session=next' } });
  assert.deepEqual(h.errors, []);
  assert.equal(h.sockets.length, 2);
  next.welcome('next');
  assert.equal(old.closed, true);
  next.frame('notification', chatEvent());
  assert.equal(h.events.length, 1);
  assert.equal(h.requests.filter(({ init }) => init.method === 'POST').length, 2);
  assert.equal(h.ready(), 1);
  const root = 'wss://eventsub.wss.twitch.tv?session=another';
  next.frame('session_reconnect', { session: { reconnect_url: root } });
  await flush();
  const latest = h.sockets[2];
  assert.equal(latest.url, 'https://eventsub.wss.twitch.tv/?session=another');
  latest.welcome('another');
  latest.frame('revocation', { subscription: { status: 'authorization_revoked' } });
  assert.deepEqual(h.errors, ['permission']);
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

test('abort closes an upgrade that arrives late during handoff without accepting it', async (t) => {
  let finish;
  let upgrades = 0;
  const h = setup(t, {
    upgrade: () =>
      ++upgrades === 2
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : undefined,
  });
  await flush();
  const old = h.sockets[0];
  old.welcome();
  await flush();
  old.frame('session_reconnect', { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv/ws?session=next' } });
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
  assert.equal(old.closed, true);
  assert.equal(late.closed, true);
  assert.equal(late.accepted, false);
  assert.deepEqual(h.errors, []);
});

test('rejects upgrade redirects', async (t) => {
  const h = setup(t, { upgrade: () => ({ status: 302 }) });
  await flush();
  assert.deepEqual(h.errors, ['network']);
  assert.equal(h.requests.filter(({ init }) => init.headers?.Upgrade).length, 1);
});

test('rejects oversized socket frames', async (t) => {
  const h = setup(t);
  await flush();
  h.sockets[0].dispatchEvent(new MessageEvent('message', { data: 'x'.repeat(65_537) }));
  assert.deepEqual(h.errors, ['network']);
  assert.equal(h.sockets[0].closed, true);
});

test('a large validation response cannot allocate an unbounded body or open EventSub', async (t) => {
  const h = setup(t, { fetch: async () => response({ ...token, unused: 'x'.repeat(65536) }) });
  await flush();
  assert.deepEqual(h.errors, ['network']);
  assert.equal(h.sockets.length, 0);
});

test('a repeated reconnect frame during an outstanding handoff does not start another upgrade', async (t) => {
  const gate = Promise.withResolvers();
  let upgrades = 0;
  const h = setup(t, { upgrade: () => (++upgrades === 2 ? gate.promise : undefined) });
  t.after(() => gate.resolve({ status: 101, webSocket: { close() {} } }));
  await flush();
  const old = h.sockets[0];
  old.welcome();
  await flush();
  const payload = { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv/ws?session=next' } };
  old.frame('session_reconnect', payload);
  old.frame('session_reconnect', payload);
  assert.deepEqual(h.errors, []);
  assert.equal(upgrades, 2);
  const next = { close() {}, accept() {} };
  // Abort the pending handoff without requiring a socket implementation here.
  h.controller.abort();
  gate.resolve({ status: 101, webSocket: next });
  await flush();
});
