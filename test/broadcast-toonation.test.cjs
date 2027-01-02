const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { alertboxUrl, overlaySocketUrl, parseAlert } = loadTypeScriptModule('src/broadcast/providers/toonation.ts');
const { connectToonation } = require('./broadcast-transport.cjs');

const widget = 'https://toon.at/widget/alertbox/mock-Alert_09';
const sink = 'https://ws.toon.at/session123.foo==';
const example = {
  code: 101,
  content: {
    account: 'private-7',
    name: '바다',
    amount: 2000,
    donation_id: 3,
    hideinfo: 0,
    message: 'private message',
  },
};
const donation = { type: 'donation', userId: 'private-7', displayName: '바다', amount: 2000, eventId: 'receipt:3' };
class MockSocket extends EventTarget {
  accepted = false;
  sent = [];
  closed = 0;
  accept() {
    this.accepted = true;
  }
  send(value) {
    this.sent.push(value);
  }
  close() {
    this.closed++;
  }
  frame(data) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

test('only fixed Toonation widget and socket origins are accepted, including escaped payload markup', () => {
  assert.equal(alertboxUrl(widget), widget);
  assert.equal(alertboxUrl(`${widget}/?hide=true#hint`), widget);
  for (const input of [
    null,
    {},
    '',
    `${widget}/other`,
    `${widget}%2Fevil`,
    widget.replace('https', 'http'),
    widget.replace('toon.at', 'toon.at@example.org'),
    widget.replace('toon.at', 'example.org'),
    widget.replace('toon.at', 'toon.at.example.org'),
    widget.replace('toon.at', 'toon.at:8443'),
    widget.replace('alertbox', 'chatbox'),
    `${widget}#\n`,
    widget + '-'.repeat(1024),
  ])
    assert.equal(alertboxUrl(input), null);
  for (const page of [
    '{"payload": "session123.foo=="}',
    String.raw`{\"payload\":\"session123.foo==\"}`,
    String.raw`{\u0022payload\u0022: \u0022session123.foo==\u0022,}`,
  ])
    assert.equal(overlaySocketUrl(page), sink);
  for (const payload of ['', '../x', 'url?q=1', 'https://example.org/', 'x#fragment', 'x'.repeat(4100)])
    assert.equal(overlaySocketUrl(JSON.stringify({ payload })), null);
  assert.equal(overlaySocketUrl('widget_malformed_url_desc {"payload":"error"}'), null);
});

test('donation parsing is restricted to identified, visible, positive integer alerts and omits messages', () => {
  const parse = (overrides) =>
    parseAlert(JSON.stringify({ ...example, content: { ...example.content, ...overrides } }));
  assert.deepEqual(parse({}), donation);
  assert.deepEqual(parse({ account: 123, amount: '1200', hideinfo: '0' }), {
    ...donation,
    userId: '123',
    amount: 1200,
  });
  for (const change of [
    { account: null },
    { account: 0 },
    { account: 'anonymous' },
    { account: 'null' },
    { name: ' ' },
    { hideinfo: 1 },
    { hideinfo: true },
    { amount: null },
    { amount: '1.4' },
    { amount: 0 },
    { amount: -1 },
    { amount: 1.5 },
    { amount: '2000원' },
  ])
    assert.equal(parse(change), null);
  for (const input of [null, undefined, {}, '{}', '{', 'x'.repeat(65537), JSON.stringify({ ...example, code: 102 })])
    assert.equal(parseAlert(input), null);
  assert.equal(parse({}).eventId, parse({}).eventId);
  assert.equal(parse({ account: '001', donation_id: '003' }).eventId, 'receipt:003');
  assert.equal(parse({ account: '001', donation_id: '003' }).userId, '001');
  assert.equal(parse({ amount: Number.MAX_SAFE_INTEGER }).amount, Number.MAX_SAFE_INTEGER);
  assert.equal(parse({ amount: Number.MAX_SAFE_INTEGER + 1 }), null);
  assert.equal(parse({ account: Number.MAX_SAFE_INTEGER + 1 }), null);
  assert.equal(parse({ name: 'x'.repeat(129) }), null);
  const fallback = { ...example, event_id: 'opaque', content: { ...example.content, donation_id: null } };
  assert.equal(parseAlert(JSON.stringify(fallback)).eventId, 'receipt:opaque');
  assert.notEqual(parse({ donation_id: undefined }).eventId, parse({ donation_id: undefined }).eventId);
});

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('Expected state was not reached');
}

function connection(controller, states, overrides = {}) {
  return {
    clientId: '',
    accessToken: widget,
    chat: false,
    donation: true,
    signal: controller.signal,
    onReady: () => states.push('ready'),
    onEvent: (event) => states.push(event),
    onError: (error) => states.push(error),
    ...overrides,
  };
}

test('server connects directly, sends pong, relays only normalized donations, and stops on denial', async (t) => {
  const socket = new MockSocket();
  const network = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    network.push({ url, options });
    if (url === widget) return new Response('<script>let alert = {"payload":"session123.foo=="};</script>');
    return { status: 101, webSocket: socket };
  });
  const states = [];
  const running = connectToonation(connection(controller, states, { accessToken: `${widget}?private=not_sent` }));
  await waitFor(() => states.includes('ready'));
  assert.deepEqual(
    network.map((row) => row.url),
    [widget, sink]
  );
  assert.equal(network[0].options.redirect, 'error');
  assert.equal(network[0].options.cache, 'no-store');
  assert.equal(network[1].options.redirect, 'manual');
  assert.deepEqual(network[1].options.headers, { Upgrade: 'websocket' });
  assert.equal(socket.accepted, true);
  socket.frame('#ping');
  socket.frame('#pong');
  socket.frame('{"code":102}');
  socket.frame(JSON.stringify(example));
  socket.frame('#block');
  socket.frame(JSON.stringify(example));
  await running;
  assert.equal(socket.closed, 1);
  assert.deepEqual(socket.sent, ['#pong']);
  assert.deepEqual(states, ['ready', donation, 'permission']);
});

test('invalid inputs and failed provider responses use generic errors', async (t) => {
  const controller = new AbortController();
  let page;
  let upgrade = false;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return upgrade ? new Response(widget, { status: 302 }) : page;
  });
  const states = [];
  await connectToonation(connection(controller, states, { accessToken: 'https://example.org/' }));
  assert.deepEqual(states.splice(0), ['overlay']);
  assert.equal(calls, 0);
  await connectToonation(connection(controller, states, { donation: false }));
  assert.deepEqual(states.splice(0), ['overlay']);
  assert.equal(calls, 0);
  for (const [response, error] of [
    [new Response(widget, { status: 403 }), 'overlay'],
    [new Response(widget, { status: 503 }), 'network'],
    [new Response('widget_malformed_url_desc'), 'overlay'],
    [new Response('{"payload":"../bad"}'), 'overlay'],
  ]) {
    page = response;
    await connectToonation(connection(controller, states));
    assert.deepEqual(states.splice(0), [error]);
  }
  page = new Response('{"payload":"session123.foo=="}');
  // Return an unsuccessful upgrade, without following its redirect.
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url === sink) {
      upgrade = true;
      return new Response(widget, { status: 302 });
    }
    return original(url, options);
  };
  try {
    await connectToonation(connection(controller, states));
    assert.deepEqual(states.splice(0), ['network']);
    assert.equal(upgrade, true);
  } finally {
    globalThis.fetch = original;
  }
});

test('abort, socket error and peer close remove listeners and close once', async (t) => {
  let socket;
  t.mock.method(globalThis, 'fetch', async (url) =>
    url === widget ? new Response('{"payload":"session123.foo=="}') : { status: 101, webSocket: socket }
  );
  for (const end of ['abort', 'error', 'close']) {
    socket = new MockSocket();
    const controller = new AbortController();
    const states = [];
    const running = connectToonation(connection(controller, states));
    await waitFor(() => states.includes('ready'));
    if (end === 'abort') controller.abort();
    else socket.dispatchEvent(new Event(end));
    await running;
    socket.frame('#ping');
    controller.abort();
    assert.deepEqual(socket.sent, []);
    assert.equal(socket.closed, 1);
    assert.deepEqual(states, end === 'abort' ? ['ready'] : ['ready', 'network']);
  }
});

test('aborting before a late fetch resolves never opens a socket or emits events', async (t) => {
  let resolvePage;
  let fetchSignal;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls++;
    fetchSignal = options.signal;
    return new Promise((resolve) => {
      resolvePage = resolve;
    });
  });
  const controller = new AbortController();
  const states = [];
  const running = connectToonation(connection(controller, states));
  controller.abort();
  await running;
  assert.equal(fetchSignal.aborted, true);
  resolvePage(new Response('{"payload":"session123.foo=="}'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(states, []);
});

test('repeated receipt IDs are delivered once while unidentified gifts remain distinct', async (t) => {
  const socket = new MockSocket();
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.method(globalThis, 'fetch', async (url) =>
    url === widget ? new Response('{"payload":"session123.foo=="}') : { status: 101, webSocket: socket }
  );
  const states = [];
  const running = connectToonation(connection(controller, states));
  await waitFor(() => states.includes('ready'));
  socket.frame(JSON.stringify(example));
  socket.frame(JSON.stringify(example));
  const unidentified = JSON.stringify({ ...example, content: { ...example.content, donation_id: undefined } });
  socket.frame(unidentified);
  socket.frame(unidentified);
  assert.equal(states.length, 4);
  assert.deepEqual(states[1], donation);
  assert.notEqual(states[2].eventId, states[3].eventId);
  controller.abort();
  await running;
});

test('Toonation filters test and replay markers at both levels before the video preference', () => {
  const parse = (top, content, video) =>
    parseAlert(JSON.stringify({ ...example, ...top, content: { ...example.content, ...content } }), video);
  const media = { video_info: { title: 'ordinary' } };
  assert.equal(parse({}, media), null);
  assert.deepEqual(parse({}, media, true), donation);
  assert.deepEqual(
    parse({ test: '0' }, { video_info: null, isReplay: 'false', message: 'test replay 영상 후원' }),
    donation
  );
  for (const key of ['test', 'isTest', 'is_test', 'test_noti', 'replay_noti', 'replay', 'isReplay', 'is_replay']) {
    for (const value of [true, 1, '1', 'true', 'Y']) {
      const flag = { [key]: value };
      for (const enable of [false, true]) {
        assert.equal(parse(flag, {}, enable), null);
        assert.equal(parse({}, flag, enable), null);
        assert.equal(parse(flag, media, enable), null);
        assert.equal(parse({}, { ...flag, ...media }, enable), null);
      }
    }
  }
});

test('Toonation widget test packets with a valid account and amount never grant entries', () => {
  for (const video_info of [null, { title: 'sample' }]) {
    const content = { account: 'sample', uid: 'sample-id', name: 'Sample', amount: 1000, test_noti: 1, video_info };
    const frame = JSON.stringify({ test: 1, code: 101, content });
    assert.equal(parseAlert(frame), null);
    assert.equal(parseAlert(frame, true), null);
  }
});
