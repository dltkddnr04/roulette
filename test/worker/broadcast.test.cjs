const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const events = require('./frames.cjs');
const { runtime, site } = require('./runtime.cjs');
const { loadTypeScriptModule } = require('../load-typescript.cjs');
const { connectDirect } = loadTypeScriptModule('src/broadcast/directConnect.ts');

const linkId = () => randomUUID().replaceAll('-', '');
const providerSecret =
  /private-|test-access|test-refresh|MockSecret|accessToken|refreshToken|fixture-key|"(?:amount|identity|ticket|chatJoined|eventId)"|[a-z]+-code"|!참가|!참여|!join/;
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
  const attempts = new Map();
  let activeTab;
  let activeSocket;
  const stop = (source) => {
    attempts.get(source)?.abort();
    attempts.delete(source);
  };
  const stopAll = () => {
    for (const source of [...attempts.keys()]) stop(source);
  };
  async function upgrade(url, signal) {
    const target = new URL(url);
    target.protocol = 'https:';
    const response = await (await mf.getWorker('mock')).fetch(target.href, { headers: { Upgrade: 'websocket' } });
    if (signal.aborted || !response.webSocket) throw new Error('Fixture socket unavailable');
    return response.webSocket;
  }
  function direct(notice) {
    const { source, id, epoch } = notice;
    const send = (packet) =>
      activeSocket?.send(JSON.stringify({ type: 'host.broadcast', action: 'direct', source, id, epoch, packet }));
    if (notice.op === 'result') {
      attempts.get(source)?.results.get(notice.seq)?.(notice);
      return;
    }
    stop(source);
    const controller = new AbortController();
    const results = new Map();
    const attempt = { send, abort: () => controller.abort(), results };
    attempts.set(source, attempt);
    let seq = 0;
    const rpc = (_method, _data) =>
      new Promise((resolve) => {
        const index = ++seq;
        results.set(index, (result) => {
          results.delete(index);
          resolve(
            new Response([204, 205, 304].includes(result.status) ? null : result.body, { status: result.status })
          );
        });
        send({ op: 'rpc', seq: index, method: _method, data: _data });
      });
    // Match the browser worker's command filtering before sending an event.
    const settings = settingsBySource.get(source);
    connectDirect(
      source,
      {
        chat: settings?.chat ?? source !== 'toonation',
        donation: settings?.donation ?? true,
        signal: controller.signal,
        onReady: () => send({ op: 'ready' }),
        onError: (reason) => send({ op: 'error', reason }),
        onEvent: (event) => {
          if (
            event.type === 'chat' &&
            !settingsBySource
              .get(source)
              ?.commands?.split(',')
              .some((command) => command.trim().toLowerCase() === event.text.trim().toLowerCase())
          )
            return;
          send({ op: 'event', event });
        },
      },
      rpc,
      upgrade
    );
  }
  const settingsBySource = new Map();
  t.after(async () => {
    stopAll();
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
    if (session && activeTab && session !== activeTab) stopAll();
    if (session) activeTab = session;
    const res = await mf.dispatchFetch(`${room}/ws`, { headers: { Upgrade: 'websocket', Origin: site } });
    const ws = res.webSocket;
    assert.ok(ws);
    if (session) activeSocket = ws;
    clients.push(ws);
    const messages = [];
    const send = (value) => {
      if (value.type === 'host.broadcast' && value.action === 'stop') stop(value.source);
      if (value.type === 'host.broadcast' && value.settings) settingsBySource.set(value.source, value.settings);
      if (value.type === 'host.roster' && ['standby', 'sharing'].includes(value.action)) stopAll();
      if (value.type === 'host.close') stopAll();
      ws.send(JSON.stringify(value));
    };
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'broadcast.direct') direct(message);
      else messages.push(message);
    });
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
  function post(resource, id, session = tab, cookie = '', extra = {}) {
    return mf.dispatchFetch(`${room}/broadcast/${resource}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
        'X-Room-Session': session,
        Origin: site,
        ...(cookie && { cookie }),
      },
      body: JSON.stringify({ id, chat: true, donation: true, ...extra }),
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
  async function mock(source, frames, leg) {
    const res = await mf.dispatchFetch('http://127.0.0.1/api/__fixture__/events', {
      method: 'POST',
      body: JSON.stringify({ source, frames, leg }),
    });
    assert.equal(res.status, source ? 204 : 200);
    if (!source) return res.json();
  }
  return { tab, connect, authorize, post, mock, mf, report: (source, packet) => attempts.get(source).send(packet) };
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
      commands: '!참가, !참여, !join',
      multiply: true,
      step: source === 'twitch' ? 100 : 1000,
      cap: 100,
    },
  };
}

test(
  'workerd keeps provider credentials private and supports direct sockets, renewal and host handover',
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
  const resumesAt = host.messages.length;
  await switchMode('both');
  await host.wait('live', 'toonation', resumesAt);
  host.send(start('twitch', id, { ticket }));
  await host.wait('auth', 'twitch');
  const final = await mock();
  assert.equal(final.exchanges, 0);
  assert.deepEqual(final.active, ['toonation']);
});

test('workerd suspends provider sockets without reauthorizing, and sends only admitted profiles to game sockets', async (t) => {
  const { connect, authorize, mock, post } = await setup(t, 'broadcast');
  const host = await connect();
  const handles = {};
  for (const source of ['twitch', 'chzzk', 'toonation']) {
    const id = (handles[source] = linkId());
    host.send(
      start(source, id, source === 'toonation' ? { overlay: events.overlay } : { ticket: await authorize(source, id) })
    );
    await host.wait('live', source);
  }
  host.send({ type: 'avatar.sync' });
  const change = async (action) => {
    const from = host.messages.length;
    host.send({ type: 'host.roster', action });
    return (await until(() => host.messages.slice(from).find((m) => m.snapshot?.mode === action), action)).snapshot;
  };
  const initial = await mock();
  assert.equal(initial.exchanges, 2);
  for (const mode of ['standby', 'sharing']) {
    const off = await change(mode);
    assert.equal(off.joinsOpen, mode === 'sharing');
    await until(async () => !(await mock()).active.length, 'all provider sockets closed');
    assert.equal((await post('twitch/authorize', linkId())).status, 403);
    const from = host.messages.length;
    await change(mode === 'sharing' ? 'both' : 'broadcast');
    for (const source of Object.keys(handles)) await host.wait('live', source, from);
    const after = await mock();
    assert.equal(after.exchanges, initial.exchanges);
    assert.deepEqual(after.active, initial.active);
  }
  const guest = await connect(null);
  await mock(
    'twitch',
    events.twitch.map((frame) => frame.replaceAll('private-acct', '72567195'))
  );
  // Pause during the separate profile batch window, before the image is
  // loaded. The admitted entry must keep its pending lookup on resume.
  await until(
    () =>
      host.messages.some((m) => m.type === 'roster.update' && m.members.some((person) => person.source === 'twitch')),
    'first profile pending'
  );
  await change('sharing');
  const restart = host.messages.length;
  await change('both');
  for (const platform of Object.keys(handles)) await host.wait('live', platform, restart);
  await mock('chzzk', events.chzzk);
  await mock('toonation', [events.gift('overlay-1', 'Moon', 1000)]);
  const photos = (client) => client.messages.filter((m) => m.type === 'room.avatars').flatMap((m) => m.images);
  await until(() => photos(host).length === 2, 'both batched profile images');
  assert.equal(photos(guest).length, 0);
  guest.send({ type: 'avatar.sync' });
  await until(() => photos(guest).length === 2, 'guest profile catch-up');
  for (const client of [host, guest]) {
    assert.doesNotMatch(JSON.stringify(client.messages), providerSecret);
    assert.doesNotMatch(JSON.stringify(client.messages), /72567195|https:\/\/static-cdn|https:\/\/nng-phinf/);
    assert.doesNotMatch(JSON.stringify(client.messages.filter((m) => m.type !== 'room.avatars')), /data:image/);
    const images = photos(client);
    assert.equal(new Set(images.map((img) => img.participantId)).size, 2);
    for (const img of images) assert.match(img.image, /^data:image\/png;base64,/);
  }
  const paused = await change('sharing');
  const profiles = paused.participants.filter((member) =>
    photos(host).some((img) => img.participantId === member.participantId)
  );
  assert.deepEqual(profiles.map((m) => m.source).sort(), ['chzzk', 'twitch']);
  host.send({ type: 'host.broadcast', source: 'twitch', action: 'stop', id: handles.twitch });
  const index = host.messages.length;
  await change('both');
  await host.wait('live', 'toonation', index);
  await host.wait('live', 'chzzk', index);
  assert.deepEqual((await mock()).active, ['chzzk', 'toonation']);
  assert.equal((await mock()).exchanges, 2);
  const original = paused.participants.find((p) => p.source === 'twitch');
  host.send({
    type: 'host.roster',
    action: { type: 'edit-broadcast', participantId: original.participantId, expected: original.marbles, marbles: 12 },
  });
  await until(
    () => host.messages.some((m) => m.snapshot?.participants.some((p) => p.marbles === 12)),
    'manual quantity'
  );
  host.send({ type: 'host.roster', action: 'clear-broadcast' });
  await until(() => host.messages.slice(index).some((m) => m.snapshot?.participants.length === 1), 'preserve QR only');
  host.send({ type: 'host.roster', action: 'clear-all' });
  await until(() => guest.messages.some((m) => m.code === 'roster_cleared'), 'guest reset');
  assert.deepEqual((await mock()).active, ['chzzk', 'toonation']);
  await mock('toonation', [events.gift('overlay-2', 'Next', 2000)]);
  await until(
    () =>
      host.messages.some((m) => m.type === 'roster.update' && m.people === 1 && m.members[0]?.displayName === 'Next'),
    'fresh roster'
  );
});

test('saved login requires the active host, provider cookie and explicit restore; forgetting invalidates the old proof', async (t) => {
  const { connect, tab, post, authorize, mock, mf } = await setup(t);
  const host = await connect();
  const id = linkId();
  const source = 'twitch';
  const settings = start(source, id, {}).settings;
  const credentials = { ticket: await authorize(source, id) };
  assert.equal((await post('twitch/remember', id)).status, 409);
  host.send(start(source, id, credentials));
  await host.wait('live', source);
  assert.equal((await post('twitch/remember', id, linkId())).status, 403);
  assert.equal((await post('twitch/remember', linkId())).status, 409);
  const stored = await post('twitch/remember', id);
  assert.equal(stored.status, 204);
  assert.equal(await stored.text(), '');
  const header = stored.headers.get('set-cookie');
  assert.match(
    header,
    /^__Host-mr_saved_twitch=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/
  );
  const cookie = header.split(';')[0];
  const proof = cookie.split('=')[1];
  const list = async () =>
    mf.dispatchFetch(`${site}/api/broadcast/platforms`, { headers: { 'X-Broadcast-Status': 'saved', cookie } });
  const status = await list();
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await status.json()).saved, ['twitch']);
  assert.equal((await post('twitch/remember', id)).status, 409);
  const replacementId = linkId();
  const replacement = await connect(replacementId);
  const freshId = linkId();
  assert.equal((await post('twitch/restore', freshId, tab, cookie, { settings })).status, 403);
  assert.equal((await post('twitch/restore', freshId, replacementId, '', { settings, proof })).status, 401);
  assert.equal((await post('chzzk/restore', freshId, replacementId, cookie, { settings })).status, 401);
  assert.equal(
    (await post('twitch/restore', freshId, replacementId, `${cookie}; ${cookie}`, { settings })).status,
    401
  );
  assert.equal(
    (await post('twitch/restore', freshId, replacementId, cookie, { settings: { ...settings, chat: false } })).status,
    400
  );
  assert.equal((await mock()).renewals, 0);
  const restored = await post('twitch/restore', freshId, replacementId, cookie, { settings });
  assert.equal(restored.status, 204);
  assert.equal(await restored.text(), '');
  assert.equal(restored.headers.get('set-cookie'), null);
  await replacement.wait('live', source);
  assert.equal((await mock()).renewals, 1);
  assert.equal((await post('twitch/restore', linkId(), replacementId, cookie, { settings })).status, 409);
  replacement.send({ type: 'host.broadcast', source, id: freshId, action: 'stop' });
  await until(async () => !(await mock()).active.length, 'stop');
  const forget = (origin) =>
    mf.dispatchFetch(`${site}/api/broadcast/twitch/forget`, {
      method: 'POST',
      headers: { cookie, Origin: origin, 'X-Broadcast-Status': 'forget' },
    });
  assert.equal((await forget('https://other.example')).status, 403);
  const removed = await forget(site);
  assert.equal(removed.status, 204);
  assert.match(removed.headers.get('set-cookie'), /Max-Age=0/);
  const stale = await list();
  assert.deepEqual((await stale.json()).saved, []);
  assert.match(stale.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await post('twitch/restore', linkId(), replacementId, cookie, { settings })).status, 204);
  await replacement.wait('auth', source);
  assert.equal((await mock()).renewals, 1);
  assert.equal((await mock()).active.length, 0);
  const frames = JSON.stringify([host.messages, replacement.messages]);
  assert.doesNotMatch(frames, providerSecret);
  assert.ok(!frames.includes(proof));
});

test(
  'opted-in activity is host-only and reports each donation with its actual grant',
  { timeout: 30000 },
  async (t) => {
    const { connect, authorize, mock } = await setup(t);
    const host = await connect();
    const guest = await connect(null);
    const twitchId = linkId();
    const twitch = start('twitch', twitchId, { ticket: await authorize('twitch', twitchId) });
    twitch.settings.notifications = true;
    host.send(twitch);
    await host.wait('live', 'twitch');

    const toonation = start('toonation', linkId(), { overlay: events.overlay });
    toonation.settings.cap = 5;
    toonation.settings.notifications = true;
    host.send(toonation);
    await host.wait('live', 'toonation');

    const activity = () => host.messages.filter((m) => m.type === 'broadcast.activity').flatMap((m) => m.items);
    await mock('twitch', [events.twitch[0]]);
    await until(() => activity().length >= 1, 'chat activity');
    assert.deepEqual(activity(), [{ kind: 'join', source: 'twitch', displayName: 'June' }]);

    const first = events.gift('gift-1', 'Moon', 4200);
    await mock('toonation', [
      first,
      first,
      events.gift('gift-2', 'Moon', 2200),
      events.gift('gift-3', 'Moon', 1000),
      events.gift('gift-4', 'Moon', 200),
    ]);
    await until(() => activity().length >= 5, 'individual donation activity');
    assert.deepEqual(activity(), [
      { kind: 'join', source: 'twitch', displayName: 'June' },
      { kind: 'donation', source: 'toonation', displayName: 'Moon', amount: 4200, marbles: 4 },
      { kind: 'donation', source: 'toonation', displayName: 'Moon', amount: 2200, marbles: 1 },
      { kind: 'donation', source: 'toonation', displayName: 'Moon', amount: 1000, marbles: 0 },
      { kind: 'donation', source: 'toonation', displayName: 'Moon', amount: 200, marbles: 0 },
    ]);
    await until(
      () => guest.messages.some((m) => m.type === 'roster.update' && m.people === 3 && m.marbles === 7),
      'public roster after gifts'
    );

    const small = events.gift('gift-small', 'Small', 500);
    await mock('toonation', [small, small]);
    await until(() => activity().length >= 6, 'below-threshold donation without a roster change');
    assert.deepEqual(activity().slice(5), [
      { kind: 'donation', source: 'toonation', displayName: 'Small', amount: 500, marbles: 0 },
    ]);
    const before = activity().length;
    host.send({
      type: 'host.broadcast',
      source: 'toonation',
      id: toonation.id,
      action: 'configure',
      settings: { ...toonation.settings, notifications: false },
    });
    // Wait for the configure frame to be processed before delivering the next gift.
    host.send({ type: 'ping', id: 'configured', clientSentAt: Date.now() });
    await until(() => host.messages.some((m) => m.type === 'pong' && m.id === 'configured'), 'configuration barrier');
    await mock('toonation', [events.gift('gift-5', 'Quiet', 1000)]);
    await until(
      () => guest.messages.some((m) => m.type === 'roster.update' && m.people === 4 && m.marbles === 8),
      'roster update with activity disabled'
    );
    await delay(350);
    assert.equal(activity().length, before);
    assert.ok(!guest.messages.some((m) => m.type === 'broadcast.activity'));
    assert.doesNotMatch(JSON.stringify(guest.messages), providerSecret);
    assert.doesNotMatch(JSON.stringify(host.messages.filter((m) => m.type !== 'broadcast.activity')), providerSecret);
  }
);

test(
  'all three server legs admit while browser delivery is suspended and release after a matching probe',
  { timeout: 30000 },
  async (t) => {
    const { connect, authorize, mock, report } = await setup(t);
    const host = await connect(),
      guest = await connect(null);
    const sources = ['chzzk', 'twitch', 'toonation'];
    for (const source of sources) {
      const id = linkId();
      host.send(
        start(
          source,
          id,
          source === 'toonation' ? { overlay: events.overlay } : { ticket: await authorize(source, id) }
        )
      );
      await host.wait('live', source);
      report(source, { op: 'visibility', hidden: true, serial: 1 });
    }
    await until(async () => {
      const info = await mock();
      return sources.every((s) => info.legs[s]?.length === 2);
    }, 'parallel provider sockets');
    // A WebSocket upgrade can precede confirmation of both subscriptions.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await mock('chzzk', events.chzzk, 2);
    await mock('twitch', events.twitch, 2);
    await mock('toonation', [events.gift('aux', 'Night', 4200)], 2);
    await until(
      () => guest.messages.some((m) => m.type === 'roster.update' && m.marbles === 12),
      'QR guest receives server-only roster'
    );
    for (const source of sources) {
      report(source, { op: 'visibility', hidden: false, serial: 2 });
      report(source, { op: 'healthy', serial: 1 });
    }
    host.send({ type: 'ping', id: 'watch', clientSentAt: Date.now() });
    const pong = await until(() => host.messages.find((m) => m.id === 'watch'), 'watchdog confirmation');
    assert.equal(pong.auxiliaryIds.length, 3);
    for (const source of sources) report(source, { op: 'healthy', serial: 2 });
    await until(async () => {
      const info = await mock();
      return sources.every((s) => info.legs[s]?.join(',') === '1');
    }, 'only original browser legs');
    await until(
      () =>
        host.messages.some(
          (m) =>
            m.type === 'snapshot' &&
            m.snapshot.participants.reduce((sum, person) => sum + (person.marbles ?? 1), 0) === 12
        ),
      'host resynchronized'
    );
    assert.ok(!guest.messages.some((m) => m.auxiliaryIds || m.type.startsWith('broadcast.')));
  }
);
