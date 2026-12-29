const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadTypeScriptModule } = require('../../test/load-typescript.cjs');
const { connectSoopWithLauncher, mapSoopMessage } = loadTypeScriptModule('experiments/soop/soopStream.ts');

const user = { userId: 'viewer', userNickname: 'Viewer' };
const origin = 'https://roulette.example';

test('maps documented chat and balloon actions with stable users and whole counts', () => {
  assert.deepEqual(mapSoopMessage('MESSAGE', { ...user, message: ' !join ' }, 'one'), {
    eventId: 'one',
    userId: 'viewer',
    displayName: 'Viewer',
    type: 'chat',
    text: '!join',
  });
  for (const action of ['BALLOON_GIFTED', 'ADBALLOON_GIFTED', 'VIDEOBALLOON_GIFTED']) {
    assert.deepEqual(mapSoopMessage(action, { ...user, count: 5 }, action), {
      eventId: action,
      userId: 'viewer',
      displayName: 'Viewer',
      type: 'donation',
      amount: 5,
    });
  }
  for (const count of [0, -1, 1.5, '5', NaN, Infinity, 1_000_000_001])
    assert.equal(mapSoopMessage('BALLOON_GIFTED', { ...user, count }, 'id'), undefined);
  for (const action of ['STICKER_GIFTED', 'SUBSCRIBED', 'BATTLE_MISSION_SETTLED', 'IN'])
    assert.equal(mapSoopMessage(action, { ...user, count: 5 }, 'id'), undefined);
  assert.equal(
    mapSoopMessage('MESSAGE', { ...user, userStatus: { isGuest: true }, message: '!join' }, 'id'),
    undefined
  );
  assert.equal(mapSoopMessage('MESSAGE', { userNickname: 'Guest', message: '!join' }, 'id'), undefined);
  assert.equal(mapSoopMessage('MESSAGE', { ...user, message: 'x'.repeat(501) }, 'id'), undefined);
});

function fixture(overrides = {}, autoJoin = true) {
  const controller = new AbortController();
  const events = [];
  const errors = [];
  const calls = [];
  const handlers = {};
  const browserHandlers = {};
  let sdk;
  let ready;
  const readyPromise = new Promise((resolve) => {
    ready = resolve;
  });
  const scope = {
    SOOP: {
      ChatSDK: class {
        constructor(id) {
          sdk = this;
          calls.push(['constructor', id]);
        }
        init() {
          calls.push(['init']);
        }
        setAuth(token) {
          calls.push(['auth', token]);
        }
        handleError(callback) {
          this.error = callback;
        }
        handleChatClosed(callback) {
          this.closed = callback;
        }
        handleReady(callback) {
          this.joined = callback;
        }
        handleMessageReceived(callback) {
          this.message = callback;
        }
        connect() {
          calls.push(['connect']);
          this.message('LOGIN', {});
          if (autoJoin) this.message('JOIN', user);
        }
      },
    },
  };
  const page = {
    on(name, callback) {
      handlers[name] = callback;
    },
    async setRequestInterception(value) {
      calls.push(['intercept', value]);
    },
    async goto(url) {
      calls.push(['goto', url]);
      handlers.request({
        isNavigationRequest: () => true,
        url: () => url,
        respond: async (response) => {
          calls.push(['response', response]);
        },
      });
    },
    async exposeFunction(name, callback) {
      scope[name] = async (value) => callback(value);
    },
    async addScriptTag({ url }) {
      calls.push(['script', url]);
    },
    async evaluate(fn, input) {
      return vm.runInNewContext(`(${fn.toString()})(input)`, { window: scope, input });
    },
  };
  const browser = {
    on(name, callback) {
      browserHandlers[name] = callback;
    },
    async newPage() {
      return page;
    },
    async close() {
      calls.push(['close']);
      browserHandlers.disconnected?.();
    },
    async version() {
      return 'test';
    },
  };
  const options = {
    clientId: 'client',
    accessToken: 'secret-token',
    chat: true,
    donation: true,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
    onError: (error) => errors.push(error),
    onReady: () => {
      calls.push(['ready']);
      ready();
    },
    ...overrides,
  };
  const launch = async (binding) => {
    calls.push(['launch', binding]);
    return browser;
  };
  return {
    controller,
    options,
    events,
    errors,
    calls,
    handlers,
    browserHandlers,
    browser,
    page,
    launch,
    readyPromise,
    sdk: () => sdk,
  };
}

test('runs the SDK bootstrap in a mock browser, restricts requests, and cleans up on abort', async () => {
  const f = fixture();
  const running = connectSoopWithLauncher(f.options, {}, origin, f.launch);
  await f.readyPromise;
  assert.deepEqual(
    f.calls.filter(([name]) => ['goto', 'script'].includes(name)),
    [
      ['goto', `${origin}/__soop_sdk_bootstrap__`],
      ['script', 'https://static.sooplive.com/build/chat-sdk/sooplive-chat-sdk.js'],
    ]
  );
  const response = f.calls.find(([name]) => name === 'response')[1];
  assert.match(response.headers['Content-Security-Policy'], /connect-src.*sooplive/);
  assert.equal(JSON.stringify(response).includes('secret-token'), false);
  assert.deepEqual(
    f.calls.filter(([name]) => ['constructor', 'init', 'auth', 'connect'].includes(name)),
    [['constructor', 'client'], ['init'], ['auth', 'secret-token'], ['connect']]
  );
  let result;
  const request = (url, navigation = false) => ({
    url: () => url,
    isNavigationRequest: () => navigation,
    continue: async () => {
      result = 'continue';
    },
    abort: async () => {
      result = 'abort';
    },
  });
  f.handlers.request(request('https://api.sooplive.com/test'));
  assert.equal(result, 'continue');
  const node = 'chat-c000020c.sooplive.com';
  for (const port of [8001, 8041, 8061, 9001]) {
    f.handlers.request(request(`wss://${node}:${port}/Websocket/streamer`));
    assert.equal(result, 'continue');
  }
  for (const target of [
    `ws://${node}:8041/Websocket/streamer`,
    `https://${node}:8041/Websocket/streamer`,
    `wss://${node}:8042/Websocket/streamer`,
    `wss://${node}:8041/other/streamer`,
    `wss://${node}:8041/Websocket/streamer?token=example`,
    `wss://user@${node}:8041/Websocket/streamer`,
    'wss://static.sooplive.com:8041/Websocket/streamer',
    'wss://chat-c000020c.sooplive.com.evil.test:8041/Websocket/streamer',
  ]) {
    f.handlers.request(request(target));
    assert.equal(result, 'abort', target);
  }
  f.handlers.request(request('https://sooplive.com.evil.test/'));
  assert.equal(result, 'abort');
  f.handlers.request(request(`${origin}/elsewhere`, true));
  assert.equal(result, 'abort');
  f.sdk().message('MESSAGE', { ...user, message: '!join' });
  f.sdk().message('BALLOON_GIFTED', { ...user, count: 3 });
  f.sdk().message('STICKER_GIFTED', { ...user, count: 3 });
  assert.equal(f.events.length, 2);
  assert.equal(f.events[0].text, '!join');
  assert.equal(f.events[1].amount, 3);
  assert.notEqual(f.events[0].eventId, f.events[1].eventId);
  f.controller.abort();
  await running;
  assert.equal(f.calls.filter(([name]) => name === 'close').length, 1);
  assert.deepEqual(f.errors, []);
});

test('a chat server login alone cannot mark SOOP ready or credit entries before room admission', async () => {
  const f = fixture({}, false);
  const running = connectSoopWithLauncher(f.options, {}, origin, f.launch);
  await new Promise((resolve) => setImmediate(resolve));
  f.sdk().message('BALLOON_GIFTED', { ...user, count: 50 });
  assert.equal(f.events.length, 0);
  assert.equal(
    f.calls.some(([name]) => name === 'ready'),
    false
  );
  f.sdk().joined();
  await f.readyPromise;
  f.sdk().message('JOIN', user);
  assert.equal(f.calls.filter(([name]) => name === 'ready').length, 1);
  f.sdk().message('BALLOON_GIFTED', { ...user, count: 50 });
  assert.equal(f.events.length, 1);
  f.controller.abort();
  await running;
});

test('rejects invalid origins before launch and ignores pre-aborted signals', async () => {
  for (const bad of ['http://example.test', 'https://example.test/path', 'https://user@example.test', 'invalid']) {
    const f = fixture();
    await connectSoopWithLauncher(f.options, {}, bad, f.launch);
    assert.deepEqual(f.errors, ['unavailable']);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  f.controller.abort();
  await connectSoopWithLauncher(f.options, {}, origin, f.launch);
  assert.deepEqual(f.calls, []);
});

test('reports provider errors and closes the browser once', async () => {
  const f = fixture();
  const running = connectSoopWithLauncher(f.options, {}, origin, f.launch);
  await f.readyPromise;
  f.sdk().error({ status: 403 });
  await running;
  assert.deepEqual(f.errors, ['permission']);
  assert.equal(f.calls.filter(([name]) => name === 'close').length, 1);
  f.browserHandlers.disconnected();
  assert.deepEqual(f.errors, ['permission']);
});

test('closes a browser that launches after cancellation', async () => {
  const f = fixture();
  let resolveLaunch;
  const launch = () =>
    new Promise((resolve) => {
      resolveLaunch = resolve;
    });
  const running = connectSoopWithLauncher(f.options, {}, origin, launch);
  f.controller.abort();
  await running;
  resolveLaunch(f.browser);
  await Promise.resolve();
  assert.equal(f.calls.filter(([name]) => name === 'close').length, 1);
  assert.deepEqual(f.errors, []);
});
