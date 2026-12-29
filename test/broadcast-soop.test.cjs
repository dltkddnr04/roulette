const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { connectSoop, mapSoopMessage } = loadTypeScriptModule('src/broadcast/soop.ts');

const user = { userId: 'viewer', userNickname: 'Viewer' };

test('maps only documented chat and balloon actions with stable users and whole counts', () => {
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

function setup() {
  const ports = [];
  const frames = [];
  const oldDocument = global.document;
  const oldChannel = global.MessageChannel;
  global.MessageChannel = class {
    constructor() {
      this.port1 = {
        close() {
          this.closed = true;
        },
      };
      this.port2 = {
        close() {
          this.closed = true;
        },
      };
      ports.push(this);
    }
  };
  global.document = {
    createElement(tag) {
      assert.equal(tag, 'iframe');
      const frame = {
        attrs: {},
        setAttribute(key, value) {
          this.attrs[key] = value;
        },
        remove() {
          this.removed = true;
        },
        contentWindow: {
          postMessage(...args) {
            frame.sent = args;
          },
        },
      };
      frames.push(frame);
      return frame;
    },
    body: { appendChild() {} },
  };
  const controller = new AbortController();
  const events = [];
  const errors = [];
  let ready = 0;
  const options = {
    clientId: 'client',
    accessToken: 'secret-token',
    chat: true,
    donation: true,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
    onError: (error) => errors.push(error),
    onReady: () => ready++,
  };
  return {
    frames,
    ports,
    controller,
    options,
    events,
    errors,
    ready: () => ready,
    restore() {
      global.document = oldDocument;
      global.MessageChannel = oldChannel;
    },
  };
}

test('isolates SDK credentials, gates events on login and cleans up on abort', () => {
  const fixture = setup();
  try {
    connectSoop(fixture.options);
    const frame = fixture.frames[0];
    const port = fixture.ports[0].port1;
    assert.equal(frame.attrs.sandbox, 'allow-scripts');
    assert.equal(frame.srcdoc.includes('secret-token'), false);
    frame.onload();
    assert.equal(frame.sent[0].accessToken, 'secret-token');
    assert.equal(frame.sent[0].chat, true);
    assert.equal(frame.sent[0].donation, true);
    assert.equal(frame.sent[1], '*');
    const receive = (data) => port.onmessage({ data });
    receive({ type: 'event', action: 'MESSAGE', message: { ...user, message: '!join' } });
    assert.equal(fixture.events.length, 0);
    receive({ type: 'ready' });
    receive({ type: 'ready' });
    assert.equal(fixture.ready(), 1);
    for (let i = 0; i < 2; i++) receive({ type: 'event', action: 'BALLOON_GIFTED', message: { ...user, count: 5 } });
    assert.equal(fixture.events.length, 2);
    assert.notEqual(fixture.events[0].eventId, fixture.events[1].eventId);
    fixture.controller.abort();
    assert.equal(frame.removed, true);
    assert.equal(port.closed, true);
    receive({ type: 'error', reason: 'network' });
    assert.deepEqual(fixture.errors, []);
  } finally {
    fixture.restore();
  }
});

test('frame bootstraps official SDK and forwards only selected callbacks', async () => {
  const fixture = setup();
  try {
    connectSoop(fixture.options);
    const html = fixture.frames[0].srcdoc;
    const scriptSource = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    let listener;
    let script;
    let sdk;
    const calls = [];
    const messages = [];
    const parent = {};
    const window = {
      addEventListener(_name, callback) {
        listener = callback;
      },
      SOOP: {
        ChatSDK: class {
          constructor(clientId) {
            calls.push(['constructor', clientId]);
            sdk = this;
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
          handleMessageReceived(callback) {
            this.message = callback;
          }
          connect() {
            calls.push(['connect']);
          }
        },
      },
    };
    const document = {
      createElement() {
        return {};
      },
      head: {
        appendChild(value) {
          script = value;
        },
      },
    };
    vm.runInNewContext(scriptSource, { window, document, parent });
    const port = {
      postMessage(value) {
        messages.push(value);
      },
    };
    listener({ source: {}, ports: [port], data: { type: 'start' } });
    assert.equal(script, undefined);
    fixture.frames[0].onload();
    listener({ source: parent, ports: [port], data: fixture.frames[0].sent[0] });
    assert.equal(script.src, 'https://static.sooplive.com/build/chat-sdk/sooplive-chat-sdk.js');
    await script.onload();
    assert.deepEqual(calls, [['constructor', 'client'], ['init'], ['auth', 'secret-token'], ['connect']]);
    sdk.message('LOGIN', {});
    sdk.message('IN', {});
    sdk.message('MESSAGE', { ...user, message: '!join' });
    sdk.message('BALLOON_GIFTED', { ...user, count: 10 });
    sdk.message('STICKER_GIFTED', { ...user, count: 10 });
    sdk.message('QUIT', {});
    assert.deepEqual(
      messages.map((item) => item.type),
      ['ready', 'event', 'event', 'error']
    );
    assert.equal(messages[1].action, 'MESSAGE');
    assert.equal(messages[2].message.count, 10);
    assert.equal(messages[3].reason, 'ended');
    sdk.error(401, 'expired');
    sdk.error({ status: 403 });
    assert.deepEqual(
      messages.slice(-2).map((item) => item.reason),
      ['auth', 'permission']
    );
  } finally {
    fixture.restore();
  }
});

test('reports a failure once and respects a pre-aborted signal', () => {
  const fixture = setup();
  try {
    connectSoop(fixture.options);
    const port = fixture.ports[0].port1;
    port.onmessage({ data: { type: 'error', reason: 'permission' } });
    port.onmessage({ data: { type: 'error', reason: 'network' } });
    assert.deepEqual(fixture.errors, ['permission']);
    fixture.controller.abort();
    connectSoop(fixture.options);
    assert.equal(fixture.frames.length, 1);
  } finally {
    fixture.restore();
  }
});
