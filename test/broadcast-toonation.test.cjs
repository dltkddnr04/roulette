const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { alertboxUrl, openOverlay, overlayEvents, overlaySocketUrl, parseAlert } = loadTypeScriptModule(
  'src/broadcast/server/toonation.ts'
);
const { connectToonation } = loadTypeScriptModule('src/broadcast/toonation.ts');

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
  assert.notEqual(parse({ donation_id: undefined }).eventId, parse({ donation_id: undefined }).eventId);
});

test('a widget on the server upgrades without following redirects, handles heartbeats and closes on denial', async (t) => {
  const socket = new MockSocket();
  const network = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    network.push({ url, options });
    if (url === widget) return new Response('<script>let alert = {"payload":"session123.foo=="};</script>');
    return { status: 101, webSocket: socket };
  });
  assert.equal((await openOverlay('https://example.org/', controller.signal)).status, 400);
  assert.equal(network.length, 0);
  const response = await openOverlay(`${widget}?private=not_sent`, controller.signal);
  assert.deepEqual(
    network.map((row) => row.url),
    [widget, sink]
  );
  assert.equal(network[0].options.redirect, 'error');
  assert.equal(network[0].options.cache, 'no-store');
  assert.equal(network[1].options.redirect, 'manual');
  assert.deepEqual(network[1].options.headers, { Upgrade: 'websocket' });
  assert.equal(socket.accepted, true);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  socket.frame('#ping');
  socket.frame('#pong');
  socket.frame('{"code":102}');
  socket.frame(JSON.stringify(example));
  socket.frame('#block');
  socket.frame(JSON.stringify(example));
  assert.equal(socket.closed, 1);
  assert.deepEqual(socket.sent, ['#pong']);
  const result = await response.text();
  assert.doesNotMatch(result, /mock-Alert|private message|session123/);
  assert.deepEqual(
    result
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [{ type: 'ready' }, donation, { type: 'denied' }]
  );
});

test('unavailable widgets and unsuccessful upgrades return generic errors and never expose the key', async (t) => {
  const signal = new AbortController().signal;
  const cases = [
    [new Response(widget, { status: 403 }), 400],
    [new Response(widget, { status: 503 }), 502],
    [new Response(`malformed ${widget}`), 422],
    [new Response('{"payload":"session123.foo=="}'), 502],
  ];
  t.mock.method(globalThis, 'fetch', async (url) =>
    url === sink ? new Response(widget, { status: 302 }) : cases[0][0]
  );
  while (cases.length) {
    const response = await openOverlay(widget, signal);
    assert.equal(response.status, cases.shift()[1]);
    assert.doesNotMatch(await response.text(), /mock-Alert|session123/);
  }
});

test('HTTP cancellation, request abort, socket error and peer close all remove listeners and timers', async () => {
  for (const end of ['cancel', 'abort', 'error', 'close']) {
    const socket = new MockSocket();
    const controller = new AbortController();
    const response = overlayEvents(socket, controller.signal);
    if (end === 'cancel') await response.body.cancel();
    else if (end === 'abort') controller.abort();
    else socket.dispatchEvent(new Event(end));
    socket.frame('#ping');
    assert.deepEqual(socket.sent, []);
    controller.abort();
    assert.equal(socket.closed, 1);
  }
});

test('host decodes split UTF-8, ignores pre-login and malformed amounts, and stops on abort', async () => {
  const controller = new AbortController();
  const states = [];
  let cancelled = false;
  const line = (event) => `${JSON.stringify(event)}\n`;
  const data = new TextEncoder().encode(
    line(donation) +
      line({ type: 'ready' }) +
      line({ type: 'heartbeat' }) +
      line({ ...donation, amount: -3 }) +
      line(donation) +
      line(donation)
  );
  const request = async (action, body, signal) => {
    assert.deepEqual({ action, body }, { action: 'listen', body: { url: widget } });
    assert.equal(signal, controller.signal);
    return new Response(
      new ReadableStream({
        start(output) {
          for (const byte of data) output.enqueue(Uint8Array.of(byte));
        },
        cancel() {
          cancelled = true;
        },
      })
    );
  };
  await connectToonation(
    {
      signal: controller.signal,
      accessToken: widget,
      donation: true,
      onReady: () => states.push('ready'),
      onEvent: (event) => {
        states.push(event);
        controller.abort();
      },
      onError: (error) => states.push(error),
    },
    request
  );
  assert.deepEqual(states, ['ready', donation]);
  assert.equal(cancelled, true);
});

test('server alert stream drives the host connector and reports denied or invalid sources', async () => {
  const controller = new AbortController();
  for (const [response, error] of [
    [new Response(null, { status: 422 }), 'overlay'],
    [new Response(null, { status: 403 }), 'permission'],
    [new Response(null, { status: 502 }), 'network'],
  ]) {
    const errors = [];
    await connectToonation({ signal: controller.signal, onError: (err) => errors.push(err) }, async () => response);
    assert.deepEqual(errors, [error]);
  }
  const socket = new MockSocket();
  const states = [];
  const body = overlayEvents(socket, controller.signal);
  socket.frame(JSON.stringify(example));
  socket.frame('#block');
  await connectToonation(
    {
      signal: controller.signal,
      accessToken: widget,
      donation: true,
      onReady: () => states.push('ready'),
      onEvent: (event) => states.push(event),
      onError: (err) => states.push(err),
    },
    async () => body
  );
  assert.deepEqual(states, ['ready', donation, 'permission']);
});
