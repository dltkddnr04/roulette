const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { openAuxiliary } = loadTypeScriptModule('src/broadcast/server/auxiliary.ts');

const flush = () => new Promise((resolve) => setImmediate(resolve));
class Socket extends EventTarget {
  accepted = false;
  closed = 0;
  sent = [];
  accept() {
    this.accepted = true;
  }
  close() {
    this.closed++;
  }
  send(data) {
    this.sent.push(data);
  }
  frame(data) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}
function setup(t, source, fetcher) {
  const controller = new AbortController();
  const events = [];
  const errors = [];
  let ready = 0;
  const originalFetch = global.fetch;
  global.fetch = fetcher;
  t.after(() => {
    controller.abort();
    global.fetch = originalFetch;
  });
  const options = {
    clientId: 'client',
    accessToken: source === 'toonation' ? 'https://toon.at/widget/alertbox/key' : 'secret',
    chat: source !== 'toonation',
    donation: true,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
    onError: (error) => errors.push(error),
    onReady: () => ready++,
  };
  return { controller, events, errors, options, open: () => openAuxiliary(source, options), ready: () => ready };
}

test('auxiliary Twitch uses server credentials and closes on abort', async (t) => {
  const socket = new Socket();
  const requests = [];
  const h = setup(t, 'twitch', async (url, init) => {
    requests.push({ url, init });
    if (url.includes('/validate'))
      return Response.json({
        client_id: 'client',
        user_id: '123',
        scopes: ['user:read:chat', 'bits:read'],
        expires_in: 3600,
      });
    if (url.startsWith('https://eventsub.')) return { status: 101, webSocket: socket };
    return new Response(null, { status: 202 });
  });
  h.open();
  await flush();
  assert.equal(socket.accepted, true);
  socket.frame(
    JSON.stringify({
      metadata: { message_type: 'session_welcome' },
      payload: {
        session: { id: 'session', keepalive_timeout_seconds: 10 },
      },
    })
  );
  await flush();
  assert.equal(h.ready(), 1);
  assert.equal(requests.filter(({ url }) => url.includes('/validate')).length, 1);
  const subscriptions = requests.filter(({ init }) => init.method === 'POST');
  assert.equal(subscriptions.length, 2);
  assert.equal(subscriptions[0].init.headers.Authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(subscriptions[0].init.body).condition, { broadcaster_user_id: '123', user_id: '123' });
  assert.equal(requests[1].init.redirect, 'manual');
  h.controller.abort();
  assert.equal(socket.closed, 1);
  socket.dispatchEvent(new Event('close'));
  assert.deepEqual(h.errors, []);
});

test('auxiliary closes a late socket after cancellation without reporting errors', async (t) => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const h = setup(t, 'chzzk', async (url) => {
    if (url.includes('/sessions/auth'))
      return Response.json({ content: { url: 'https://a.nchat.naver.com?auth=token' } });
    if (url.startsWith('https://a.nchat.')) return pending;
    throw new Error('Unexpected request');
  });
  h.open();
  await flush();
  h.controller.abort();
  const socket = new Socket();
  finish({ status: 101, webSocket: socket });
  await flush();
  assert.equal(socket.closed, 1);
  assert.equal(socket.accepted, false);
  assert.equal(h.ready(), 0);
  assert.deepEqual(h.errors, []);
});

test('auxiliary rejects unsafe CHZZK URLs before opening a socket', async (t) => {
  let count = 0;
  const h = setup(t, 'chzzk', async () => {
    count++;
    return Response.json({ content: { url: 'https://evil.example?auth=token' } });
  });
  h.open();
  await flush();
  assert.equal(count, 1);
  assert.deepEqual(h.errors, ['unavailable']);
});

test('auxiliary Toonation resolves the widget server-side and cleans up on denial', async (t) => {
  const socket = new Socket();
  const requests = [];
  const h = setup(t, 'toonation', async (url) => {
    requests.push(url);
    return url.startsWith('https://toon.at/')
      ? new Response('{"payload":"session"}')
      : { status: 101, webSocket: socket };
  });
  const opening = h.open();
  await flush();
  assert.equal(h.ready(), 1);
  assert.deepEqual(requests, ['https://toon.at/widget/alertbox/key', 'https://ws.toon.at/session']);
  socket.frame('#block');
  await opening;
  assert.equal(socket.closed, 1);
  assert.deepEqual(h.errors, ['permission']);
});

test('an already aborted connection does not start', async (t) => {
  let count = 0;
  const h = setup(t, 'twitch', async () => {
    count++;
    throw new Error();
  });
  h.controller.abort();
  await h.open();
  assert.equal(count, 0);
  assert.deepEqual(h.errors, []);
});
