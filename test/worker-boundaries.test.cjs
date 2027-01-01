const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { fetch: worker } = load('src/worker.ts');
const { decodeClientFrame } = load('src/room/server/frame.ts');
const { SHARED_ROOM_MAX_MESSAGE_BYTES: limit } = load('src/sharedRoomProtocol.ts');
const { readJsonBody } = load('src/server/http.ts');
const { encodeBase64Url, generateToken } = load('src/server/credentials.ts');

test('room and OAuth credentials retain their original unpadded base64url representation', () => {
  for (const size of [0, 1, 2, 3, 9, 18, 32]) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => 255 - i);
    assert.equal(encodeBase64Url(bytes), Buffer.from(bytes).toString('base64url'));
    assert.equal(Buffer.from(generateToken(size), 'base64url').length, size);
  }
});

test('room frames enforce an exact UTF-8 byte limit and preserve bounded error correlation', () => {
  for (const fill of ['a', '가', '🌕']) {
    const example = JSON.stringify({ type: 'ping', id: 'id', clientSentAt: 1, padding: '' });
    const available = limit - Buffer.byteLength(example);
    const size = Buffer.byteLength(fill);
    const exact = `${example.slice(0, -2) + fill.repeat(Math.floor(available / size)) + ' '.repeat(available % size)}"}`;
    assert.equal(Buffer.byteLength(exact), limit);
    assert.equal(decodeClientFrame(exact).type, 'ping');
    assert.equal(decodeClientFrame(`${exact} `).code, 'message_too_large');
  }
  assert.equal(decodeClientFrame(new ArrayBuffer(1)).code, 'invalid_message');
  assert.equal(decodeClientFrame('{').code, 'invalid_message');
  const invalid = decodeClientFrame(JSON.stringify({ type: 'host.schedule', requestId: 's' }));
  assert.equal(invalid.code, 'invalid_replay');
  assert.equal(invalid.requestId, 's');
  assert.equal(decodeClientFrame(JSON.stringify({ type: 'host.result', requestId: '\n' })).requestId, undefined);
});

test('bounded HTTP reads handle split Unicode text and stop reading a chunked oversized body', async () => {
  const data = new TextEncoder().encode('{"name":"새"}');
  const make = (bytes) =>
    new Request('https://room.test', {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      }),
      duplex: 'half',
    });
  assert.deepEqual(await readJsonBody(make(data), data.length), { name: '새' });
  assert.equal(await readJsonBody(make(data), data.length - 1), null);
  let stopped = false;
  const request = new Request('https://room.test', {
    method: 'POST',
    duplex: 'half',
    body: new ReadableStream({
      pull(controller) {
        controller.enqueue(data);
      },
      cancel() {
        stopped = true;
      },
    }),
  });
  assert.equal(await readJsonBody(request, 10), null);
  assert.ok(stopped);
});

test('room upgrades and asset reads cannot carry saved logins or broadcast request headers', async () => {
  const observed = [];
  const service = {
    async fetch(request) {
      observed.push(request);
      return new Response('ok');
    },
  };
  const env = { ROOMS: { getByName: () => service }, ASSETS: service };
  const origin = 'https://room.test';
  for (const path of ['/app.js', '/api/rooms/ABCDEFGHJK/ws?extra=discard']) {
    const request = new Request(origin + path, {
      headers: {
        origin,
        upgrade: 'websocket',
        cookie: 'saved=private',
        authorization: 'Bearer private',
        'x-room-session': 'private',
      },
    });
    const response = await worker(request, env);
    assert.equal(response.status, 200);
    const forwarded = observed.at(-1);
    for (const name of ['cookie', 'authorization', 'x-room-session']) {
      assert.equal(forwarded.headers.has(name), false);
      assert.equal(request.headers.has(name), true);
    }
    assert.equal(forwarded.headers.get('origin'), origin);
    assert.equal(forwarded.headers.get('upgrade'), 'websocket');
    assert.equal(new URL(forwarded.url).search, '');
  }
  assert.equal(observed.length, 2);
});
