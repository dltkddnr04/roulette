const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const events = require('./frames.cjs');
const { runtime, site } = require('./runtime.cjs');

const linkId = () => randomUUID().replaceAll('-', '');
const providerSecret =
  /private-|test-access|test-refresh|MockSecret|accessToken|refreshToken|fixture-key|"(?:amount|identity|ticket|chatJoined|eventId)"|[a-z]+-code"|!참가/;
async function until(read, description) {
  const end = Date.now() + 5000;
  do {
    const result = await read();
    if (result) return result;
    await delay(15);
  } while (Date.now() < end);
  assert.fail(`Timeout waiting for ${description}`);
}

async function setup(t, mode = 'both') {
  const mf = runtime();
  const clients = [];
  t.after(async () => {
    for (const client of clients) {
      try {
        client.close();
      } catch {}
    }
    await mf.dispose();
  });
  const create = await mf.dispatchFetch(`${site}/api/rooms?mode=${mode}`, { method: 'POST' });
  assert.equal(create.status, 200);
  const { roomCode, hostToken, protocolVersion } = await create.json();
  const room = `${site}/api/rooms/${roomCode}`;
  const tab = linkId();
  async function connect(session = tab) {
    const res = await mf.dispatchFetch(`${room}/ws`, { headers: { Upgrade: 'websocket', Origin: site } });
    const ws = res.webSocket;
    assert.ok(ws);
    clients.push(ws);
    const messages = [];
    const send = (value) => ws.send(JSON.stringify(value));
    ws.addEventListener('message', (event) => messages.push(JSON.parse(event.data)));
    ws.accept();
    const auth = session
      ? { role: 'host', hostToken, broadcastSession: session }
      : { role: 'guest', displayName: 'QR' };
    send({ type: 'hello', protocolVersion, ...auth });
    await until(() => messages.length, 'hello');
    assert.equal(messages[0].type, session ? 'snapshot' : 'joined');
    return {
      ws,
      messages,
      send,
      wait: (status, source, from = 0) =>
        until(
          () => messages.slice(from).find((m) => m.status === status && m.source === source),
          `${source} ${status}`
        ),
    };
  }
  function post(resource, id, session = tab) {
    return mf.dispatchFetch(`${room}/broadcast/${resource}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
        'X-Room-Session': session,
        Origin: site,
      },
      body: JSON.stringify({ id, chat: true, donation: true }),
    });
  }
  async function authorize(source, id, code = `${source}-code`) {
    const start = await post(`${source}/authorize`, id);
    assert.equal(start.status, 200);
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const auth = await start.json();
    assert.deepEqual(Object.keys(auth).sort(), ['state', 'url']);
    assert.doesNotMatch(JSON.stringify(auth), providerSecret);
    const target = new URL(`/api/broadcast/${source}/callback`, site);
    target.searchParams.set('code', code);
    target.searchParams.set('state', auth.state);
    const callback = await mf.dispatchFetch(target.href, { headers: { cookie } });
    assert.equal(callback.status, 200);
    const html = await callback.text();
    assert.doesNotMatch(html, providerSecret);
    assert.ok(!html.includes(code));
    const ticket = /ticket:expected==="[\w-]{43}" \? "([\w-]{43})"/.exec(html)?.[1];
    assert.ok(ticket);
    return ticket;
  }
  async function mock(source, frames) {
    const res = await mf.dispatchFetch('http://127.0.0.1/api/__fixture__/events', {
      method: 'POST',
      body: JSON.stringify({ source, frames }),
    });
    assert.equal(res.status, source ? 204 : 200);
    if (!source) return res.json();
  }
  return { tab, connect, authorize, post, mock };
}

function start(source, id, credential) {
  return {
    type: 'host.broadcast',
    source,
    id,
    action: 'start',
    ...credential,
    settings: {
      chat: source !== 'toonation',
      donation: true,
      commands: '!참가, !join, /join',
      multiply: true,
      step: source === 'twitch' ? 100 : 1000,
      cap: 100,
    },
  };
}

test(
  'workerd keeps provider credentials and sockets server-side, including renewal and host handover',
  { timeout: 30000 },
  async (t) => {
    const { connect, tab, post, authorize, mock } = await setup(t);
    assert.equal((await post('twitch/authorize', linkId())).status, 403);
    const host = await connect();
    const guest = await connect(null);
    assert.equal((await post('twitch/authorize', linkId(), linkId())).status, 403);
    for (const route of ['toonation/listen', 'twitch/exchange', 'twitch/refresh', 'chzzk/session', 'chzzk/subscribe'])
      assert.equal((await post(route, linkId())).status, 404);
    const starts = [];
    for (const source of ['twitch', 'chzzk', 'toonation']) {
      const id = linkId();
      const credential =
        source === 'toonation'
          ? { overlay: events.overlay }
          : { ticket: await authorize(source, id, source === 'twitch' ? 'rotate-token' : undefined) };
      const message = start(source, id, credential);
      starts.push(message);
      host.send(message);
      const status = await host.wait('live', source);
      assert.equal(status.id, id);
    }
    const alive = await until(async () => {
      const info = await mock();
      return info.pongs && info;
    }, 'overlay heartbeat');
    assert.equal(alive.exchanges, 2);
    assert.deepEqual(alive.active, ['chzzk', 'toonation', 'twitch']);
    assert.deepEqual(alive.subscriptions, ['channel.chat.message', 'channel.cheer', 'chat', 'donation']);
    await mock('twitch', events.twitch);
    await mock('chzzk', events.chzzk);
    const donation = events.gift('private-gift', 'Moon', 4200);
    await mock('toonation', [donation, donation]);
    for (const participant of [host, guest]) {
      await until(
        () => participant.messages.some((m) => m.type === 'roster.update' && m.marbles === 12 && m.people === 4),
        'same public roster'
      );
      assert.doesNotMatch(JSON.stringify(participant.messages), providerSecret);
    }
    assert.ok(!guest.messages.some((m) => m.type.startsWith('broadcast.')));
    assert.equal(alive.renewals, 1);
    for (const client of [host, guest]) {
      client.send({ type: 'ping', id: 'ping-1', clientSentAt: Date.now() });
      const pong = await until(() => client.messages.find((m) => m.type === 'pong'), 'connection heartbeat');
      assert.deepEqual(pong.streamIds, client === host ? starts.map((m) => m.id) : undefined);
    }
    const resumed = await connect(tab);
    for (const { id, source, settings } of starts) {
      resumed.send({ type: 'host.broadcast', action: 'resume', id, source, settings });
      await resumed.wait('live', source);
    }
    const before = resumed.messages.length;
    await mock('twitch', [
      JSON.stringify({
        metadata: { message_type: 'revocation' },
        payload: { subscription: { status: 'authorization_revoked' } },
      }),
    ]);
    await resumed.wait('permission', 'twitch', before);
    assert.equal((await mock()).renewals, 1);
    assert.doesNotMatch(JSON.stringify(resumed.messages), providerSecret);
    const fresh = await connect(linkId());
    await until(async () => !(await mock()).active.length, 'release of all upstream sockets');
    assert.equal((await post('twitch/authorize', linkId())).status, 403);
    fresh.send(starts[0]);
    await fresh.wait('auth', 'twitch');
    assert.equal((await mock()).exchanges, 2);
    assert.doesNotMatch(JSON.stringify(fresh.messages), providerSecret);
    fresh.send({ type: 'host.close' });
    await until(() => guest.messages.some((m) => m.type === 'room.closed'), 'room close');
  }
);

test('a guest, a mismatched grant, and a reused ticket cannot open a stream', { timeout: 20000 }, async (t) => {
  const { connect, authorize, mock } = await setup(t);
  const host = await connect();
  const guest = await connect(null);
  guest.send(start('toonation', linkId(), { overlay: events.overlay }));
  await until(() => guest.messages.some((m) => m.code === 'not_authenticated'), 'guest rejection');
  const id = linkId();
  const ticket = await authorize('twitch', id);
  const message = start('twitch', id, { ticket });
  host.send({ ...message, settings: { ...message.settings, chat: false } });
  await host.wait('auth', 'twitch');
  const empty = await mock();
  assert.deepEqual(empty.active, []);
  assert.equal(empty.exchanges, 0);
  host.send(message);
  await host.wait('live', 'twitch');
  host.send({ type: 'host.broadcast', action: 'stop', id, source: 'twitch' });
  await until(async () => !(await mock()).active.length, 'stop');
  const index = host.messages.length;
  host.send(message);
  await host.wait('auth', 'twitch', index);
  assert.equal((await mock()).exchanges, 1);
  const bad = linkId();
  host.send(start('chzzk', bad, { ticket: await authorize('chzzk', bad, 'invalid-code') }));
  await host.wait('auth', 'chzzk');
  host.send(start('toonation', linkId(), { overlay: 'https://example.org/alertbox/blocked' }));
  await host.wait('overlay', 'toonation');
  assert.doesNotMatch(JSON.stringify(host.messages), providerSecret);
  assert.deepEqual((await mock()).active, []);
});

test('workerd blocks broadcast access in sharing-only rooms and invalidates tickets on disable', async (t) => {
  const { connect, post, authorize, mock } = await setup(t, 'sharing');
  const host = await connect();
  const snapshot = host.messages[0].snapshot;
  assert.equal(snapshot.mode, 'sharing');
  assert.equal(snapshot.joinsOpen, true);
  assert.equal((await post('twitch/authorize', linkId())).status, 403);
  host.send(start('toonation', linkId(), { overlay: events.overlay }));
  await until(() => host.messages.some((m) => m.code === 'broadcast_disabled'), 'overlay refusal');
  assert.deepEqual((await mock()).active, []);
  async function switchMode(action) {
    const index = host.messages.length;
    host.send({ type: 'host.roster', action });
    return until(() => host.messages.slice(index).find((m) => m.snapshot?.mode === action), action);
  }
  await switchMode('both');
  const id = linkId();
  const ticket = await authorize('twitch', id);
  host.send(start('toonation', linkId(), { overlay: events.overlay }));
  await host.wait('live', 'toonation');
  await mock('toonation', [events.gift('mode-accepted', 'Entry', 2000)]);
  await until(() => host.messages.some((m) => m.type === 'roster.update' && m.marbles === 2), 'admission');
  const off = await switchMode('sharing');
  assert.equal(off.snapshot.participants[0].marbles, 2);
  await until(async () => !(await mock()).active.length, 'overlay disconnection');
  assert.equal((await post('twitch/authorize', linkId())).status, 403);
  await switchMode('both');
  host.send(start('twitch', id, { ticket }));
  await host.wait('auth', 'twitch');
  const final = await mock();
  assert.equal(final.exchanges, 0);
  assert.deepEqual(final.active, []);
});
