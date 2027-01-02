const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { connectDirect } = loadTypeScriptModule('src/broadcast/directConnect.ts');
const { twitchRpc } = loadTypeScriptModule('src/broadcast/server/twitchStream.ts');
const { toonationRpc } = loadTypeScriptModule('src/broadcast/server/toonation.ts');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function options(controller, overrides = {}) {
  return {
    chat: true,
    donation: true,
    signal: controller.signal,
    onEvent() {},
    onReady() {},
    onError() {},
    ...overrides,
  };
}

test('direct Twitch uses only allowlisted RPC fields and validates reconnect destinations', async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const calls = [];
  const sockets = [];
  class Socket extends EventTarget {
    accept() {}
    close() {
      this.closed = true;
    }
    send() {}
    frame(type, payload) {
      this.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify({ metadata: { message_type: type }, payload }) })
      );
    }
  }
  const errors = [];
  let ready = false;
  connectDirect(
    'twitch',
    options(controller, {
      onReady: () => {
        ready = true;
      },
      onError: (e) => errors.push(e),
    }),
    async (action, data) => {
      calls.push({ action, data });
      return action === 'validate'
        ? Response.json({ userId: '123', scopes: ['user:read:chat', 'bits:read'], expiresIn: 3600 })
        : new Response(null, { status: 204 });
    },
    async (url) => {
      assert.equal(url, 'wss://eventsub.wss.twitch.tv/ws');
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    }
  );
  await flush();
  sockets[0].frame('session_welcome', { session: { id: 'session', keepalive_timeout_seconds: 10 } });
  await flush();
  assert.equal(ready, true);
  assert.deepEqual(calls, [
    { action: 'validate', data: {} },
    { action: 'subscribe', data: { sessionId: 'session', type: 'channel.chat.message' } },
    { action: 'subscribe', data: { sessionId: 'session', type: 'channel.cheer' } },
  ]);
  sockets[0].frame('session_reconnect', { session: { reconnect_url: 'wss://evil.example/ws' } });
  assert.deepEqual(errors, ['network']);
  assert.equal(sockets[0].closed, true);
});

test('direct Toonation rejects foreign socket URLs returned by RPC', async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const errors = [];
  let opened = false;
  await connectDirect(
    'toonation',
    options(controller, { onError: (e) => errors.push(e) }),
    async (action, data) => {
      assert.equal(action, 'socket');
      assert.deepEqual(data, {});
      return Response.json({ url: 'wss://evil.example/socket' });
    },
    async () => {
      opened = true;
      throw new Error();
    }
  );
  assert.equal(opened, false);
  assert.deepEqual(errors, ['overlay']);
});

test('Twitch RPC derives identity and scopes from server credentials', async (t) => {
  const controller = new AbortController();
  const requests = [];
  const oldFetch = global.fetch;
  t.after(() => {
    global.fetch = oldFetch;
    controller.abort();
  });
  global.fetch = async (url, init) => {
    requests.push({ url, init });
    if (url.includes('/validate'))
      return Response.json({
        client_id: 'client',
        user_id: '123',
        scopes: ['user:read:chat', 'bits:read'],
        expires_in: 3600,
      });
    return new Response(null, { status: 202 });
  };
  const config = options(controller, { clientId: 'client', accessToken: 'secret' });
  const response = await twitchRpc(config, 'subscribe', {
    sessionId: 'session',
    type: 'channel.chat.message',
    broadcaster_user_id: '999',
    user_id: '999',
    accessToken: 'attacker',
  });
  assert.equal(response.status, 204);
  assert.equal(requests[1].init.headers.Authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(requests[1].init.body).condition, { broadcaster_user_id: '123', user_id: '123' });
  assert.equal((await twitchRpc(config, 'subscribe', { sessionId: '../bad', type: 'channel.cheer' })).status, 400);
  assert.equal(
    (await twitchRpc({ ...config, donation: false }, 'subscribe', { sessionId: 'session', type: 'channel.cheer' }))
      .status,
    400
  );
  const validated = await (await twitchRpc(config, 'validate', {})).json();
  assert.equal(JSON.stringify(validated).includes('secret'), false);
  assert.equal('client_id' in validated, false);
});

test('Toonation RPC only fetches the configured widget and returns a fixed host socket', async (t) => {
  const controller = new AbortController();
  const oldFetch = global.fetch;
  t.after(() => {
    global.fetch = oldFetch;
    controller.abort();
  });
  let requested;
  global.fetch = async (url) => {
    requested = url;
    return new Response('{"payload":"safe/path"}');
  };
  const config = options(controller, { accessToken: 'https://toon.at/widget/alertbox/key' });
  const response = await toonationRpc(config, 'socket', { url: 'https://evil.example' });
  assert.equal(requested, 'https://toon.at/widget/alertbox/key');
  assert.deepEqual(await response.json(), { url: 'wss://ws.toon.at/safe/path' });
  assert.equal((await toonationRpc({ ...config, accessToken: 'https://evil.example' }, 'socket', {})).status, 403);
});

test('Twitch caches validation briefly for subscriptions and always revalidates on request', async (t) => {
  const controller = new AbortController();
  const oldFetch = global.fetch;
  const now = Date.now;
  let time = 1000;
  let validations = 0;
  Date.now = () => time;
  t.after(() => {
    global.fetch = oldFetch;
    Date.now = now;
    controller.abort();
  });
  global.fetch = async (url) => {
    if (url.includes('/validate')) {
      validations++;
      return Response.json({
        client_id: 'client',
        user_id: '123',
        scopes: ['user:read:chat', 'bits:read'],
        expires_in: 3600,
      });
    }
    return new Response(null, { status: 202 });
  };
  const config = options(controller, { clientId: 'client', accessToken: 'secret' });
  const subscribe = () => twitchRpc(config, 'subscribe', { sessionId: 'session', type: 'channel.cheer' });
  assert.equal((await twitchRpc(config, 'validate', {})).status, 200);
  assert.equal((await subscribe()).status, 204);
  assert.equal((await subscribe()).status, 204);
  assert.equal(validations, 1);
  await twitchRpc(config, 'validate', {});
  assert.equal(validations, 2);
  time += 60_001;
  await subscribe();
  assert.equal(validations, 3);
  config.accessToken = 'replacement';
  await subscribe();
  assert.equal(validations, 4);
});
