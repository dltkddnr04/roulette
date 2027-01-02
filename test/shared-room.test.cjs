const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { transactionSync } = require('./sqlite-transaction.cjs');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { RoomDurableObject } = loadTypeScriptModule('src/roomDurableObject.ts');
const { SHARED_ROOM_PROTOCOL_VERSION, ROOM_VERSION_ERROR } = loadTypeScriptModule('src/sharedRoomProtocol.ts');
const { SharedRoomClient } = loadTypeScriptModule('src/sharedRoomClient.ts');
const roomCode = 'ABCDEFGHJK';
// Chromium canvas, solid red, 96 by 96.
const guestPhoto =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCABgAGADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAYH/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AkgEu2sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB/9k=';

function makeRoom(env = {}, alarmOverrides = {}) {
  const db = new DatabaseSync(':memory:');
  const sockets = [];
  let failSql;
  const state = {
    storage: {
      transactionSync: transactionSync(db),
      sql: {
        exec(query, ...bindings) {
          if (failSql?.test(query)) throw new Error('injected SQL failure');
          return db.prepare(query).all(...bindings);
        },
      },
      setAlarm() {},
      deleteAlarm() {},
      ...alarmOverrides,
    },
    acceptWebSocket(socket) {
      sockets.push(socket);
    },
    getWebSockets() {
      return sockets.filter((socket) => !socket.closed);
    },
  };
  let room = new RoomDurableObject(state, env);
  function socket() {
    const socket = {
      messages: [],
      send(message) {
        this.messages.push(JSON.parse(message));
      },
      close() {
        this.closed = true;
      },
      serializeAttachment(value) {
        this.attachment = value;
      },
      deserializeAttachment() {
        return this.attachment;
      },
    };
    state.acceptWebSocket(socket);
    return socket;
  }
  function create(mode = 'both') {
    return room.fetch(
      new Request('https://example.test/internal/create', {
        method: 'POST',
        body: JSON.stringify({ roomCode, hostToken: 'host-secret', expiresAt: Date.now() + 86_400_000, mode }),
      })
    );
  }
  function hello(socket, fields) {
    return room.webSocketMessage(
      socket,
      JSON.stringify({ type: 'hello', protocolVersion: SHARED_ROOM_PROTOCOL_VERSION, ...fields })
    );
  }
  return {
    get room() {
      return room;
    },
    socket,
    create,
    hello,
    state: () => JSON.parse(db.prepare('SELECT value FROM room_state').get()?.value),
    failWrites(expression) {
      failSql = expression;
    },
    avatarCount: () => db.prepare('SELECT COUNT(*) AS n FROM room_avatars').get().n,
    persist(record) {
      db.prepare('UPDATE room_state SET value = ?').run(JSON.stringify(record));
      // Only a fresh instance can observe a fixture imported outside the DO.
      room = new RoomDurableObject(state, env);
    },
    wake() {
      return new RoomDurableObject(state, env);
    },
  };
}

// Delay cryptographic operations to exercise real event interleaving deterministically.
function gateDigests() {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const original = globalThis.crypto;
  const gates = [];
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: {
      getRandomValues: original.getRandomValues.bind(original),
      subtle: {
        async digest(...args) {
          await new Promise((resolve) => gates.push(resolve));
          return original.subtle.digest(...args);
        },
      },
    },
  });
  return {
    gates,
    release() {
      for (const resolve of gates.splice(0)) resolve();
    },
    restore() {
      Object.defineProperty(globalThis, 'crypto', descriptor);
    },
  };
}

async function waitForGates(gate, count) {
  for (let i = 0; i < 100 && gate.gates.length < count; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(gate.gates.length, count);
}

test('concurrent creation preserves the first room', async () => {
  const fixture = makeRoom();
  const gate = gateDigests();
  try {
    const first = fixture.create();
    const second = fixture.create();
    await waitForGates(gate, 2);
    gate.release();
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    assert.equal(fixture.state().roomCode, roomCode);
  } finally {
    gate.restore();
  }
});

test('concurrent joins preserve participants and enforce unique names', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const sockets = [fixture.socket(), fixture.socket(), fixture.socket()];
  const gate = gateDigests();
  try {
    const joins = sockets.map((socket, i) =>
      fixture.hello(socket, {
        role: 'guest',
        displayName: ['Alice', 'Bob', 'alice'][i],
      })
    );
    await waitForGates(gate, 3);
    gate.release();
    await Promise.all(joins);
    const state = fixture.state();
    assert.equal(state.participants.length, 2);
    assert.deepEqual(
      state.participants.map((participant) => participant.order),
      [0, 1]
    );
    assert.equal(new Set(state.participants.map((participant) => participant.displayName.toLowerCase())).size, 2);
    assert.equal(sockets.filter((socket) => socket.messages.some((message) => message.type === 'joined')).length, 2);
    assert.equal(
      sockets.filter((socket) => socket.messages.some((message) => message.code === 'name_duplicate')).length,
      1
    );
  } finally {
    gate.restore();
  }
});

test('duplicate hello on one socket authenticates once', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const socket = fixture.socket();
  const gate = gateDigests();
  try {
    const joins = ['Alice', 'Bob'].map((displayName) => fixture.hello(socket, { role: 'guest', displayName }));
    await waitForGates(gate, 2);
    gate.release();
    await Promise.all(joins);
    assert.equal(fixture.state().participants.length, 1);
    assert.equal(socket.messages.filter((message) => message.type === 'joined').length, 1);
    assert.ok(socket.messages.some((message) => message.code === 'already_authenticated'));
  } finally {
    gate.restore();
  }
});

test('a join waiting for credentials cannot reopen a closed room', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const guest = fixture.socket();
  const gate = gateDigests();
  try {
    const joining = fixture.hello(guest, { role: 'guest', displayName: 'Alice' });
    await waitForGates(gate, 1);
    await fixture.room.webSocketMessage(host, JSON.stringify({ type: 'host.close' }));
    gate.release();
    await joining;
    assert.equal(fixture.state().status, 'closed');
    assert.equal(fixture.state().participants.length, 0);
  } finally {
    gate.restore();
  }
});

test('resume and a new join preserve both participants', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const first = fixture.socket();
  await fixture.hello(first, { role: 'guest', displayName: 'Alice' });
  const joined = first.messages.find((message) => message.type === 'joined');
  first.close();
  const resumed = fixture.socket();
  const second = fixture.socket();
  const gate = gateDigests();
  try {
    const operations = [
      fixture.hello(resumed, { role: 'guest', participantId: joined.participantId, resumeToken: joined.resumeToken }),
      fixture.hello(second, { role: 'guest', displayName: 'Bob' }),
    ];
    await waitForGates(gate, 2);
    gate.release();
    await Promise.all(operations);
    assert.equal(fixture.state().participants.length, 2);
    assert.equal(resumed.attachment.participantId, joined.participantId);
    assert.ok(resumed.messages.some((message) => message.type === 'joined'));
  } finally {
    gate.restore();
  }
});

function makeBrowser(t) {
  const originals = new Map(
    ['window', 'WebSocket'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  const sockets = [];
  const timers = new Map();
  let timerId = 0;
  const session = new Map();
  class Socket {
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
    }
    addEventListener(type, listener) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    emit(type, event = {}) {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
    open() {
      this.readyState = 1;
      this.emit('open');
    }
    receive(message) {
      this.emit('message', { data: JSON.stringify(message) });
    }
    send(message) {
      if (this.failSend) throw new Error('send failed');
      this.sent.push(JSON.parse(message));
    }
    close(code = 1000) {
      this.readyState = 3;
      this.emit('close', { code });
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { protocol: 'https:', host: 'example.test' },
      sessionStorage: {
        getItem(key) {
          return session.get(key) ?? null;
        },
        setItem(key, value) {
          session.set(key, value);
        },
        removeItem(key) {
          session.delete(key);
        },
      },
      setTimeout(callback) {
        const id = ++timerId;
        timers.set(id, callback);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
      setInterval() {
        return ++timerId;
      },
      clearInterval() {},
    },
  });
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return { sockets, timers };
}

function snapshot(revision = 0) {
  return {
    protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
    roomCode,
    revision,
    createdAt: 1,
    updatedAt: 1,
    expiresAt: Date.now() + 86_400_000,
    status: 'open',
    mode: 'both',
    joinsOpen: true,
    participants: [],
  };
}

const replay = {
  version: 1,
  seed: 1,
  mapIndex: 0,
  participants: ['Alice'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: false,
};
const playback = { speed: 1, fastForward: false };

function joined(revision = 0) {
  return { type: 'joined', participantId: 'alice-id', resumeToken: 'alice-token', snapshot: snapshot(revision) };
}

function hostClient() {
  window.sessionStorage.setItem('mbr_shared_room_host_code', roomCode);
  window.sessionStorage.setItem(`mbr_shared_room_host:${roomCode}`, 'host-secret');
  return SharedRoomClient.restoreHost();
}

async function connectClient(client, sockets) {
  const connected = client.connect();
  const socket = sockets.at(-1);
  socket.open();
  socket.receive(client.role === 'guest' ? joined() : { type: 'snapshot', snapshot: snapshot() });
  await connected;
  return socket;
}

test('connection close before authentication and manual disconnect settle connect', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = SharedRoomClient.forGuest(roomCode);
  const first = client.connect();
  sockets[0].close();
  await assert.rejects(first, /connection closed/);
  const second = client.connect();
  client.disconnect();
  await assert.rejects(second, /disconnected/);
});

test('replacement closes permanently and old socket messages cannot alter the session', async (t) => {
  const { sockets, timers } = makeBrowser(t);
  const client = SharedRoomClient.forGuest(roomCode);
  const old = await connectClient(client, sockets);
  old.close(1006);
  const connecting = client.connect();
  const current = sockets.at(-1);
  current.open();
  current.receive(joined(2));
  await connecting;
  old.receive({ type: 'snapshot', snapshot: snapshot(99) });
  assert.equal(client.currentSnapshot.revision, 2);
  current.close(4001);
  assert.equal(client.status, 'closed');
  // The earlier transient disconnect may have left a scheduled callback.
  for (const callback of timers.values()) callback();
  assert.equal(sockets.length, 2);
  await assert.rejects(client.connect(), /closed/);
  client.disconnect();
});

test('pending schedule rejects on disconnect and on send failure', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = hostClient();
  const socket = await connectClient(client, sockets);
  const pending = client.scheduleRound(replay, playback);
  // scheduleRound waits for connect before sending.
  await Promise.resolve();
  await Promise.resolve();
  socket.close(1006);
  await assert.rejects(pending, /disconnected/);
  const reconnecting = client.connect();
  const next = sockets.at(-1);
  next.open();
  next.receive({ type: 'snapshot', snapshot: snapshot() });
  await reconnecting;
  next.failSend = true;
  await assert.rejects(client.scheduleRound(replay, playback), /send failed/);
  client.disconnect();
});

test('a guest handshake waits for credentials even if a newer broadcast arrives first', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = SharedRoomClient.forGuest(roomCode);
  const pending = client.join('Alice');
  const socket = sockets[0];
  socket.open();
  socket.receive({ type: 'snapshot', snapshot: snapshot(5) });
  assert.equal(client.status, 'connecting');
  assert.equal(client.currentParticipantId, null);
  socket.receive(joined(4));
  await pending;
  assert.equal(client.currentParticipantId, 'alice-id');
  assert.equal(client.currentSnapshot.revision, 5);
  assert.equal(client.status, 'connected');
  client.disconnect();
});

test('missing handshake and schedule acknowledgements time out and release pending requests', async (t) => {
  const { sockets, timers } = makeBrowser(t);
  const client = hostClient();
  const pending = client.connect();
  Array.from(timers.values())[0]();
  await assert.rejects(pending, /timed out/);
  await connectClient(client, sockets);
  const schedule = client.scheduleRound(replay, playback);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(timers.size, 1);
  Array.from(timers.values())[0]();
  await assert.rejects(schedule, /timed out/);
  assert.equal(client.status, 'reconnecting');
  client.disconnect();
  assert.equal(timers.size, 0);
});

function runningSnapshot(revision, status = 'running', roundId = 'round-1') {
  return {
    ...snapshot(revision),
    scheduledRound: {
      roundId,
      sequence: 1,
      replay,
      playback,
      status,
      startAt: 1,
      playbackEffectiveAt: 1,
      playbackSequence: 0,
    },
  };
}

test('a host result survives an interrupted socket and retries once per authenticated connection', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = hostClient();
  const old = await connectClient(client, sockets);
  old.receive({ type: 'snapshot', snapshot: runningSnapshot(1) });
  old.close(1006);
  const winners = ['Alice'];
  client.reportResult('round-1', winners);
  winners[0] = 'modified';
  for (let i = 0; i < 2; i++) {
    const reconnecting = client.connect();
    const current = sockets.at(-1);
    current.open();
    assert.ok(!current.sent.some((v) => v.type === 'host.result'));
    current.receive({ type: 'snapshot', snapshot: runningSnapshot(2 + i) });
    await reconnecting;
    current.receive({ type: 'snapshot', snapshot: runningSnapshot(2 + i) });
    assert.deepEqual(
      current.sent.filter((v) => v.type === 'host.result'),
      [{ type: 'host.result', roundId: 'round-1', winners: ['Alice'] }]
    );
    current.close(1006);
  }
  const reconnecting = client.connect();
  const finished = sockets.at(-1);
  finished.open();
  finished.receive({ type: 'snapshot', snapshot: runningSnapshot(4, 'finished') });
  await reconnecting;
  assert.ok(!finished.sent.some((v) => v.type === 'host.result'));
  client.disconnect();
});

test('reconnection never sends a stale host result to a subsequent round', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = hostClient();
  const old = await connectClient(client, sockets);
  old.receive({ type: 'snapshot', snapshot: runningSnapshot(1) });
  old.close(1006);
  client.reportResult('round-1', ['Alice']);
  const reconnecting = client.connect();
  const current = sockets.at(-1);
  current.open();
  current.receive({ type: 'snapshot', snapshot: runningSnapshot(2, 'running', 'round-2') });
  await reconnecting;
  assert.ok(!current.sent.some((v) => v.type === 'host.result'));
  client.disconnect();
});

test('broadcasts reach only authenticated sockets and skip disconnected peers', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  const unknown = fixture.socket();
  const broken = fixture.socket();
  const first = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  await fixture.hello(broken, { role: 'guest', displayName: 'Leaving' });
  broken.send = () => {
    throw new Error('closed');
  };
  await fixture.hello(first, { role: 'guest', displayName: 'Alice' });
  await fixture.hello(fixture.socket(), { role: 'guest', displayName: 'Bob' });
  assert.equal(unknown.messages.length, 0);
  for (const peer of [host, first]) {
    assert.equal(peer.messages.at(-1).type, 'roster.update');
    assert.equal(peer.messages.at(-1).people, 3);
    assert.deepEqual(
      peer.messages.at(-1).members.map((item) => item.displayName),
      ['Bob']
    );
  }
  await fixture.room.webSocketClose(first, 4000);
  assert.ok(first.closed);
});

test('closing a replaced host does not clear current guest synchronization requests', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const old = fixture.socket(),
    current = fixture.socket(),
    guest = fixture.socket();
  const hostHello = { role: 'host', hostToken: 'host-secret', supportsPhysicsTickCatchUp: true };
  await fixture.hello(old, hostHello);
  await fixture.hello(guest, { role: 'guest', displayName: 'Alice', supportsPhysicsTickCatchUp: true });
  await fixture.room.webSocketMessage(
    old,
    JSON.stringify({ type: 'host.schedule', requestId: 'test-schedule', replay, playback })
  );
  const { roundId, startAt } = fixture.state().scheduledRound;
  const originalNow = Date.now;
  try {
    Date.now = () => startAt + 20;
    await fixture.room.alarm();
    await fixture.hello(current, hostHello);
    await fixture.room.webSocketMessage(
      guest,
      JSON.stringify({ type: 'guest.sync-request', requestId: 'sync-1', roundId })
    );
    assert.equal(fixture.state().pendingSyncRequests.length, 1);
    await fixture.room.webSocketClose(old, 4001);
    assert.equal(fixture.state().pendingSyncRequests.length, 1);
    await fixture.room.webSocketClose(current, 4000);
    assert.equal(fixture.state().pendingSyncRequests.length, 0);
    assert.equal(guest.messages.at(-1).reason, 'host_unavailable');
  } finally {
    Date.now = originalNow;
  }
});

test('room handshakes reject peers that discard the simulation ruleset', async () => {
  const fixture = makeRoom();
  await fixture.create();
  for (const protocolVersion of [1, 2, SHARED_ROOM_PROTOCOL_VERSION + 1]) {
    const guest = fixture.socket();
    await fixture.hello(guest, { protocolVersion, role: 'guest', displayName: 'Alice' });
    assert.equal(guest.messages.at(-1).code, 'protocol_mismatch');
    assert.equal(guest.attachment?.authenticated, undefined);
    const host = fixture.socket();
    await fixture.hello(host, { protocolVersion, role: 'host', hostToken: 'host-secret' });
    assert.equal(host.messages.at(-1).code, 'protocol_mismatch');
    assert.equal(host.attachment?.authenticated, undefined);
  }
  assert.equal(fixture.state().participants.length, 0);
});

test('older room records migrate while their unversioned scheduled replay stays on the original rules', async () => {
  for (const protocolVersion of [1, 2]) {
    const fixture = makeRoom();
    await fixture.create();
    const host = fixture.socket();
    await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
    await fixture.room.webSocketMessage(
      host,
      JSON.stringify({ type: 'host.schedule', requestId: 'old', replay, playback })
    );
    const record = fixture.state();
    assert.ok(record.scheduledRound);
    fixture.persist({ ...record, protocolVersion });
    const replacement = fixture.socket();
    await fixture.hello(replacement, { role: 'host', hostToken: 'host-secret' });
    const { snapshot } = replacement.messages.find((m) => m.type === 'snapshot');
    assert.equal(snapshot.protocolVersion, SHARED_ROOM_PROTOCOL_VERSION);
    assert.deepEqual(snapshot.scheduledRound.replay, replay);
  }
});

test('only compatible hibernated sockets resume and receive the exact scheduled ruleset', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const current = fixture.socket();
  await fixture.hello(current, { role: 'guest', displayName: 'Alice' });
  const obsolete = fixture.socket();
  obsolete.attachment = { role: 'guest', authenticated: true, participantId: 'legacy' };
  const room = fixture.wake();
  const versioned = { ...replay, rulesetVersion: 2 };
  await room.webSocketMessage(
    host,
    JSON.stringify({ type: 'host.schedule', requestId: 'next', replay: versioned, playback })
  );
  assert.equal(fixture.state().scheduledRound.replay.rulesetVersion, 2);
  assert.equal(current.messages.find((m) => m.type === 'round.scheduled').round.replay.rulesetVersion, 2);
  assert.equal(obsolete.closed, true);
  assert.deepEqual(
    obsolete.messages.map((m) => m.code),
    ['protocol_mismatch']
  );
});

test('a newer guest on an older Worker gets a reload instruction and stops retrying', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = SharedRoomClient.forGuest(roomCode);
  const connected = client.connect();
  const socket = sockets.at(-1);
  socket.open();
  assert.equal(socket.sent[0].protocolVersion, SHARED_ROOM_PROTOCOL_VERSION);
  socket.receive({ type: 'error', code: 'protocol_mismatch', message: 'Unsupported room protocol version' });
  await assert.rejects(connected, { message: ROOM_VERSION_ERROR });
  assert.equal(client.status, 'closed');
  assert.equal(sockets.length, 1);
});

function digest(number) {
  return number.toString(16).padStart(64, '0');
}

function entry(identity, eventId, kind = 'chat', count = 1, cap = 3, displayName = 'Alice', source = 'twitch') {
  return { source, identity: digest(identity), eventId: digest(eventId), displayName, kind, count, cap };
}

async function sendRoom(fixture, socket, message) {
  await fixture.room.webSocketMessage(socket, JSON.stringify(message));
}

// Inject normalized provider output at the internal server boundary. The
// Miniflare suite exercises actual provider sockets and host control frames.
function entries(fixture, values) {
  return fixture.room.applyStreamEntries(values);
}

async function roster(fixture, host, action) {
  await sendRoom(fixture, host, { type: 'host.roster', action });
}

test('QR and stream entries share names and capacity, persist counts and hide account credentials', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'Alice' });
  const chat = entry(1, 11);
  const gift = entry(1, 12, 'donation', 2);
  assert.deepEqual(await entries(fixture, [chat, gift, chat, gift]), {
    added: 3,
    skipped: 2,
    limited: 0,
  });
  let state = fixture.state();
  assert.equal(state.participants.length, 2);
  assert.equal(state.participants[1].marbles, 3);
  assert.notEqual(state.participants[1].displayName.toLowerCase(), 'alice');
  assert.equal(state.participants[1].chatJoined, true);
  assert.deepEqual(state.donationIds, [gift.eventId]);
  const snapshotMessages = [...host.messages, ...guest.messages].filter(
    (m) => m.snapshot || m.type === 'roster.update'
  );
  for (const message of snapshotMessages) {
    const serialized = JSON.stringify(message);
    for (const secret of [chat.identity, gift.eventId, 'hostTokenHash', 'resumeTokenHash', 'chatJoined'])
      assert.equal(serialized.includes(secret), false);
  }
  const wake = fixture.wake();
  assert.deepEqual(await wake.applyStreamEntries([chat, gift]), { added: 0, skipped: 2, limited: 0 });
  state = fixture.state();
  assert.equal(state.participants[1].marbles, 3);
});

test('saved SOOP entries survive a v4 upgrade but cannot reconnect or earn more marbles', async () => {
  const { applyRosterUpdate, parseRoomServerMessage, roomRoster } = loadTypeScriptModule('src/sharedRoomProtocol.ts');
  const fixture = makeRoom();
  await fixture.create();
  await fixture.hello(fixture.socket(), { role: 'guest', displayName: 'QR' });
  const record = fixture.state();
  record.protocolVersion = 4;
  record.participants.push({
    participantId: 'old-member',
    displayName: 'Former viewer',
    order: record.nextParticipantOrder++,
    joinedAt: record.createdAt,
    source: 'soop',
    marbles: 3,
    identity: digest(1),
    chatJoined: true,
  });
  fixture.persist(record);
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: 'b'.repeat(32) });
  const snapshot = parseRoomServerMessage(host.messages.find((m) => m.type === 'snapshot')).snapshot;
  assert.deepEqual(roomRoster(snapshot.participants), ['QR', 'Former viewer*3']);
  assert.equal(snapshot.participants[1].identity, undefined);
  assert.equal(snapshot.participants[1].source, 'legacy');
  const update = {
    type: 'roster.update',
    roomCode: snapshot.roomCode,
    revision: snapshot.revision + 1,
    updatedAt: snapshot.updatedAt,
    expiresAt: snapshot.expiresAt,
    people: 2,
    marbles: 5,
    members: [{ ...snapshot.participants[1], marbles: 4 }],
  };
  assert.equal(parseRoomServerMessage(update), null);
  assert.equal(applyRosterUpdate(snapshot, update), null);
  assert.equal(parseRoomServerMessage({ ...update, members: [{ ...update.members[0], source: 'soop' }] }), null);
  const control = {
    type: 'host.broadcast',
    source: 'soop',
    id: 'a'.repeat(32),
    ticket: 'x'.repeat(43),
    settings: { chat: true, donation: true, multiply: true, step: 10, cap: 100, commands: '!join' },
  };
  for (const action of ['start', 'resume', 'configure', 'stop']) {
    await sendRoom(fixture, host, { ...control, action });
    assert.equal(host.messages.at(-1).code, 'invalid_message');
  }
  assert.deepEqual(await entries(fixture, [entry(1, 31, 'donation', 2, 10, 'Former viewer', 'soop')]), {
    added: 0,
    skipped: 1,
    limited: 0,
  });
  assert.equal((await entries(fixture, [entry(2, 32)])).added, 1);
  assert.deepEqual(roomRoster(fixture.state().participants), ['QR', 'Former viewer*3', 'Alice']);
  assert.equal(fixture.state().participants[1].source, 'soop');
  const next = applyRosterUpdate(snapshot, parseRoomServerMessage(host.messages.at(-1)));
  assert.deepEqual(roomRoster(next.participants), ['QR', 'Former viewer*3', 'Alice']);
  await roster(fixture, host, 'clear-broadcast');
  assert.deepEqual(roomRoster(fixture.state().participants), ['QR']);
});

test('donation caps, global marble limit and clearing stream entries preserve QR and receipts', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'QR' });
  const gift = entry(1, 21, 'donation', 3, 3);
  assert.equal((await entries(fixture, [gift, entry(1, 22), entry(1, 23, 'donation', 1)])).added, 4);
  assert.equal(fixture.state().participants[1].marbles, 4);
  const large = entry(2, 24, 'donation', 1000, 1000, 'Large');
  const receipt = await entries(fixture, [large]);
  assert.equal(receipt.added, 995);
  assert.equal(receipt.limited, 1);
  assert.equal(
    fixture.state().participants.reduce((sum, p) => sum + (p.marbles ?? 1), 0),
    1000
  );
  assert.equal((await entries(fixture, [entry(3, 25)])).added, 0);
  await roster(fixture, host, 'clear-broadcast');
  assert.equal(fixture.state().participants.length, 1);
  assert.equal(fixture.state().participants[0].displayName, 'QR');
  assert.equal((await entries(fixture, [gift, large])).skipped, 2);
  assert.equal((await entries(fixture, [entry(1, 26)])).added, 1);
});

test('all clients including hosts are forbidden to submit events and only hosts control providers', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: 'b'.repeat(32) });
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'Guest' });
  const unknown = fixture.socket();
  await fixture.hello(unknown, { role: 'admin' });
  assert.equal(unknown.messages.at(-1).code, 'invalid_message');
  for (const socket of [host, guest, unknown]) {
    await sendRoom(fixture, socket, {
      type: 'host.entries',
      requestId: 'bad',
      entries: [entry(1, 1, 'donation', 100, 100)],
    });
    assert.equal(socket.messages.at(-1).code, 'invalid_message');
    if (socket === host) continue;
    await sendRoom(fixture, socket, { type: 'host.broadcast', action: 'stop', source: 'twitch', id: 'c'.repeat(32) });
    assert.equal(socket.messages.at(-1).code, 'not_authenticated');
    await roster(fixture, socket, 'clear-broadcast');
    assert.equal(socket.messages.at(-1).code, 'not_authenticated');
  }
  assert.equal(fixture.state().participants.length, 1);
});

test('OAuth authorization requires the active host, the correct room tab and a trusted origin', async () => {
  const fixture = makeRoom({ BROADCAST_ORIGIN: 'https://example.test', TWITCH_CLIENT_ID: 'public-app' });
  await fixture.create();
  const tab = 'b'.repeat(32);
  const authorize = (token, session = tab, origin = 'https://example.test') =>
    fixture.room.fetch(
      new Request(`${origin}/internal/broadcast/twitch/authorize`, {
        method: 'POST',
        headers: token ? { authorization: `Bearer ${token}`, 'X-Room-Session': session } : {},
        body: JSON.stringify({ id: 'c'.repeat(32), chat: true, donation: true }),
      })
    );
  assert.equal((await authorize('host-secret')).status, 403);
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: tab });
  assert.equal((await authorize()).status, 403);
  assert.equal((await authorize('wrong')).status, 403);
  assert.equal((await authorize('host-secret', 'a'.repeat(32))).status, 403);
  assert.equal((await authorize('host-secret', tab, 'https://other.example')).status, 403);
  assert.equal((await authorize('host-secret')).status, 200);
  await fixture.room.webSocketClose(host);
  assert.equal((await authorize('host-secret')).status, 403);
});

test('broadcast-only rooms deny all QR access, including resumed guests, until sharing is enabled', async () => {
  const fixture = makeRoom();
  await fixture.create('broadcast');
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const initial = host.messages.at(-1).snapshot;
  assert.equal(initial.mode, 'broadcast');
  assert.equal(initial.joinsOpen, false);
  await roster(fixture, host, 'open-qr');
  assert.equal(host.messages.at(-1).code, 'sharing_disabled');
  assert.equal(fixture.state().joinsOpen, false);
  const first = fixture.socket();
  await fixture.hello(first, { role: 'guest', displayName: 'QR' });
  assert.equal(first.messages.at(-1).code, 'sharing_disabled');
  assert.equal((await entries(fixture, [entry(1, 101, 'donation', 2)])).added, 2);
  await roster(fixture, host, 'both');
  assert.equal(host.messages.at(-1).snapshot.joinsOpen, true);
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'QR' });
  const { participantId, resumeToken } = guest.messages.at(-1);
  await roster(fixture, guest, 'broadcast');
  assert.equal(guest.messages.at(-1).code, 'not_authenticated');
  assert.equal(fixture.state().mode, 'both');
  await roster(fixture, host, 'broadcast');
  assert.ok(guest.closed);
  assert.equal(guest.messages.at(-1).code, 'sharing_disabled');
  const lastMessage = guest.messages.length;
  const session = { role: 'guest', participantId, resumeToken };
  const blocked = fixture.socket();
  await fixture.hello(blocked, session);
  assert.equal(blocked.messages.at(-1).code, 'sharing_disabled');
  assert.equal((await entries(fixture, [entry(2, 102)])).added, 1);
  assert.equal(guest.messages.length, lastMessage);
  assert.equal(fixture.state().participants.length, 3);
  await roster(fixture, host, 'both');
  const back = fixture.socket();
  await fixture.hello(back, session);
  assert.equal(back.messages.at(-1).type, 'joined');
  assert.equal(back.messages.at(-1).participantId, participantId);
  assert.equal(back.messages.at(-1).snapshot.participants.length, 3);
});

test('the sharing-only mode rejects stream controls and entries without changing the room', async () => {
  const fixture = makeRoom();
  await fixture.create('sharing');
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: 'f'.repeat(32) });
  const initial = fixture.state();
  await sendRoom(fixture, host, { type: 'host.broadcast', action: 'stop', source: 'twitch', id: '1'.repeat(32) });
  assert.equal(host.messages.at(-1).code, 'broadcast_disabled');
  await roster(fixture, host, 'clear-broadcast');
  assert.equal(host.messages.at(-1).code, 'broadcast_disabled');
  assert.deepEqual(await entries(fixture, [entry(1, 1)]), { added: 0, skipped: 1, limited: 0 });
  assert.deepEqual(fixture.state(), initial);
  await roster(fixture, host, 'close-qr');
  await roster(fixture, host, 'both');
  assert.equal(fixture.state().joinsOpen, false);
  await sendRoom(fixture, host, { type: 'host.prepare', requestId: 'locked-mode' });
  await roster(fixture, host, 'sharing');
  assert.equal(host.messages.at(-1).code, 'round_active');
  assert.equal(fixture.state().mode, 'both');
  await sendRoom(fixture, host, { type: 'host.release', requestId: 'locked-mode' });
  await roster(fixture, host, 'sharing');
  assert.equal(fixture.state().mode, 'sharing');
  assert.equal(fixture.state().joinsOpen, false);
});

test('a v5 room preserves its independent QR pause on upgrade, and malformed live modes fail closed', async () => {
  const { parseRoomServerMessage } = loadTypeScriptModule('src/sharedRoomProtocol.ts');
  const fixture = makeRoom();
  await fixture.create();
  const original = fixture.state();
  delete original.mode;
  fixture.persist({ ...original, protocolVersion: 5, joinsOpen: false });
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const next = host.messages.at(-1).snapshot;
  assert.equal(next.mode, 'both');
  assert.equal(next.joinsOpen, false);
  for (const invalid of [{ mode: undefined }, { mode: 'unknown' }, { mode: 'broadcast', joinsOpen: true }]) {
    assert.equal(parseRoomServerMessage({ type: 'snapshot', snapshot: { ...next, ...invalid } }), null);
  }
  await roster(fixture, host, 'broadcast');
  const restored = fixture.wake();
  const socket = fixture.socket();
  await restored.webSocketMessage(
    socket,
    JSON.stringify({
      type: 'hello',
      protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
      role: 'host',
      hostToken: 'host-secret',
    })
  );
  assert.equal(socket.messages.at(-1).snapshot.mode, 'broadcast');
  assert.equal(socket.messages.at(-1).snapshot.joinsOpen, false);
});

test('QR closure allows stream entries, existing guest resumes and scheduling', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'QR' });
  const joinedMessage = guest.messages.find((m) => m.type === 'joined');
  await roster(fixture, host, 'close-qr');
  const fresh = fixture.socket();
  await fixture.hello(fresh, { role: 'guest', displayName: 'Fresh' });
  assert.equal(fresh.messages.at(-1).code, 'joins_paused');
  const resumed = fixture.socket();
  await fixture.hello(resumed, {
    role: 'guest',
    participantId: joinedMessage.participantId,
    resumeToken: joinedMessage.resumeToken,
  });
  assert.equal(resumed.messages.at(-1).type, 'joined');
  assert.equal((await entries(fixture, [entry(1, 1)])).added, 1);
  await sendRoom(fixture, host, { type: 'host.schedule', requestId: 'schedule', replay, playback });
  assert.equal(fixture.state().scheduledRound.status, 'scheduled');
});

test('at 1,000 marbles one QR update stays small and the incremental host roster matches a fresh join', async (t) => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const { sockets, timers } = makeBrowser(t);
  const client = hostClient();
  const socket = await connectClient(client, sockets);
  socket.receive(host.messages[0]);
  let snapshots = 0;
  client.addEventListener('room', (event) => {
    if (event.detail.type === 'snapshot') snapshots++;
  });
  for (let start = 0; start < 998; start += 64) {
    const members = Array.from({ length: Math.min(64, 998 - start) }, (_, i) =>
      entry(start + i + 1, start + i + 1, 'chat', 1, 1, `시청자${start + i + 1}`)
    );
    await entries(fixture, members);
    const update = host.messages.at(-1);
    assert.equal(update.type, 'roster.update');
    assert.equal(update.members.length, members.length);
    socket.receive(update);
  }
  const before = client.currentSnapshot;
  assert.equal(before.participants.length, 998);
  const bonus = entry(1, 1402, 'donation', 1);
  await entries(fixture, [bonus, bonus]);
  const changed = host.messages.at(-1);
  assert.equal(changed.members.length, 1);
  socket.receive(changed);
  socket.receive(changed);
  assert.equal(before.participants[0].marbles, 1);
  assert.equal(client.currentSnapshot.participants[0].marbles, 2);
  const qr = fixture.socket();
  await fixture.hello(qr, { role: 'guest', displayName: 'QR' });
  const update = host.messages.at(-1);
  socket.receive(update);
  const latest = qr.messages.at(-1).snapshot;
  assert.deepEqual(client.currentSnapshot, latest);
  assert.equal(snapshots, 0);
  assert.equal(timers.size, 1);
  for (const run of timers.values()) run();
  assert.equal(snapshots, 1);
  const bytes = (message) => Buffer.byteLength(JSON.stringify(message));
  const full = bytes({ type: 'snapshot', snapshot: latest });
  const incremental = bytes(update);
  assert.ok(incremental * 100 < full);
  t.diagnostic(`Final QR join: ${incremental} bytes incremental, ${full} bytes for a full snapshot`);
  assert.equal(update.marbles, 1000);
  assert.equal(update.people, 999);
  client.disconnect();
});

test('a missing roster event forces resync instead of displaying incomplete participants', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = hostClient();
  const socket = await connectClient(client, sockets);
  socket.receive({
    type: 'roster.update',
    roomCode,
    revision: 4,
    updatedAt: 2,
    expiresAt: 10,
    people: 2,
    marbles: 2,
    members: [{ participantId: 'late', displayName: 'Late', order: 1, joinedAt: 2 }],
  });
  assert.equal(client.status, 'reconnecting');
  assert.deepEqual(client.currentSnapshot.participants, []);
  client.disconnect();
});

test('preparation freezes the authoritative roster before any asynchronous local recording setup', async () => {
  for (const policy of ['next', 'pause']) {
    const fixture = makeRoom();
    await fixture.create();
    const host = fixture.socket();
    await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
    const first = fixture.socket();
    await fixture.hello(first, { role: 'guest', displayName: 'Alice' });
    await roster(fixture, host, policy);
    const prepare = { type: 'host.prepare', requestId: 'boundary' };
    await sendRoom(fixture, first, prepare);
    assert.equal(fixture.state().preparation, undefined);
    await sendRoom(fixture, host, prepare);
    const frozen = host.messages.at(-1).snapshot;
    assert.deepEqual(frozen.preparation, { id: 'boundary' });
    assert.equal(frozen.participants.length, 1);
    await roster(fixture, host, 'clear-broadcast');
    assert.equal(host.messages.at(-1).code, 'round_active');
    const late = fixture.socket();
    await fixture.hello(late, { role: 'guest', displayName: 'Late' });
    assert.equal(late.messages.at(-1).type, policy === 'next' ? 'joined' : 'error');
    const receipt = await entries(fixture, [entry(1, 11), entry(1, 12, 'donation', 2)]);
    assert.equal(receipt.added, policy === 'next' ? 3 : 0);
    assert.equal(frozen.participants.length, 1);
    const schedule = {
      type: 'host.schedule',
      requestId: 'schedule',
      replay: { ...replay, participants: ['Alice'] },
      playback,
    };
    await sendRoom(fixture, host, { ...schedule, preparationId: 'another' });
    assert.equal(host.messages.at(-1).code, 'preparation_expired');
    await sendRoom(fixture, host, {
      ...schedule,
      preparationId: 'boundary',
      replay: { ...replay, participants: ['Alice*2'] },
    });
    assert.equal(host.messages.at(-1).code, 'roster_mismatch');
    assert.equal(fixture.state().scheduledRound, undefined);
    await sendRoom(fixture, host, { ...schedule, preparationId: 'boundary' });
    assert.deepEqual(fixture.state().scheduledRound.replay.participants, ['Alice']);
    assert.equal(fixture.state().preparation, undefined);
    assert.equal(fixture.state().participants.length, policy === 'next' ? 3 : 1);
  }
});

test('cancellation, timeout, host loss and host replacement all release a pending preparation', async () => {
  for (const reason of ['cancel', 'timeout', 'disconnect', 'replace']) {
    const fixture = makeRoom();
    await fixture.create();
    const host = fixture.socket();
    const credentials = { role: 'host', hostToken: 'host-secret' };
    await fixture.hello(host, credentials);
    await roster(fixture, host, 'pause');
    const prepare = { type: 'host.prepare', requestId: 'old' };
    await sendRoom(fixture, host, prepare);
    await sendRoom(fixture, host, { type: 'host.release', requestId: 'stale' });
    assert.equal(fixture.state().preparation.id, 'old');
    if (reason === 'cancel') await sendRoom(fixture, host, { type: 'host.release', requestId: 'old' });
    if (reason === 'timeout') {
      const state = fixture.state();
      state.preparation.expiresAt = 1;
      fixture.persist(state);
      await fixture.room.alarm();
    }
    if (reason === 'disconnect') await fixture.room.webSocketClose(host);
    if (reason === 'replace') await fixture.hello(fixture.socket(), credentials);
    assert.equal(fixture.state().preparation, undefined);
    const guest = fixture.socket();
    await fixture.hello(guest, { role: 'guest', displayName: 'After' });
    assert.equal(guest.messages.at(-1).type, 'joined');
    if (reason === 'timeout' || reason === 'cancel') {
      await sendRoom(fixture, host, {
        type: 'host.schedule',
        requestId: 'late',
        preparationId: 'old',
        replay,
        playback,
      });
      assert.equal(host.messages.at(-1).code, 'preparation_expired');
      assert.equal(fixture.state().scheduledRound, undefined);
    }
  }
});

test('next and pause policies apply to QR and stream admissions through scheduled/running and reopen on cancel or result', async () => {
  for (const policy of ['next', 'pause']) {
    const fixture = makeRoom();
    await fixture.create();
    const host = fixture.socket();
    await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
    const guest = fixture.socket();
    await fixture.hello(guest, { role: 'guest', displayName: 'QR' });
    const credentials = guest.messages.find((m) => m.type === 'joined');
    await roster(fixture, host, policy);
    await sendRoom(fixture, host, { type: 'host.schedule', requestId: 'schedule', replay, playback });
    for (const phase of ['scheduled', 'running']) {
      if (phase === 'running') {
        const state = fixture.state();
        state.scheduledRound.startAt = 1;
        fixture.persist(state);
        await fixture.room.alarm();
      }
      assert.equal(fixture.state().scheduledRound.status, phase);
      const qr = fixture.socket();
      await fixture.hello(qr, { role: 'guest', displayName: `QR-${phase}` });
      assert.equal(qr.messages.at(-1).type, policy === 'pause' ? 'error' : 'joined');
      if (policy === 'pause') assert.equal(qr.messages.at(-1).code, 'joins_paused');
      const receipt = await entries(fixture, [
        entry(phase === 'scheduled' ? 1 : 2, phase === 'scheduled' ? 11 : 12),
        entry(phase === 'scheduled' ? 1 : 2, phase === 'scheduled' ? 21 : 22, 'donation', 1),
      ]);
      assert.equal(receipt.added, policy === 'pause' ? 0 : 2);
      assert.equal(receipt.skipped, policy === 'pause' ? 2 : 0);
      const resumed = fixture.socket();
      await fixture.hello(resumed, {
        role: 'guest',
        participantId: credentials.participantId,
        resumeToken: credentials.resumeToken,
      });
      assert.equal(resumed.messages.at(-1).type, 'joined');
    }
    const roundId = fixture.state().scheduledRound.roundId;
    await sendRoom(
      fixture,
      host,
      policy === 'pause' ? { type: 'host.cancel', roundId } : { type: 'host.result', roundId, winners: ['Alice'] }
    );
    assert.equal(fixture.state().scheduledRound.status, policy === 'pause' ? 'cancelled' : 'finished');
    const after = fixture.socket();
    await fixture.hello(after, { role: 'guest', displayName: 'After' });
    assert.equal(after.messages.at(-1).type, 'joined');
    assert.equal((await entries(fixture, [entry(3, 31)])).added, 1);
  }
});

test('v3 records migrate with QR participants and old sockets cannot authenticate', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'Legacy' });
  const old = fixture.state();
  delete old.roundEntryPolicy;
  delete old.donationIds;
  old.protocolVersion = 3;
  fixture.persist(old);
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const snapshot = host.messages.find((message) => message.type === 'snapshot').snapshot;
  assert.equal(snapshot.protocolVersion, SHARED_ROOM_PROTOCOL_VERSION);
  assert.equal(snapshot.roundEntryPolicy, 'next');
  assert.equal(snapshot.participants[0].displayName, 'Legacy');
  const legacy = fixture.socket();
  await fixture.hello(legacy, { protocolVersion: 3, role: 'guest', displayName: 'Old' });
  assert.equal(legacy.messages.at(-1).code, 'protocol_mismatch');
  assert.equal((await entries(fixture, [entry(1, 1)])).added, 1);
  assert.equal(fixture.state().protocolVersion, SHARED_ROOM_PROTOCOL_VERSION);
});

test('same-tab reauthentication preserves the control session but a replacement gets a fresh one', async (t) => {
  const { sockets } = makeBrowser(t);
  const client = hostClient();
  const first = await connectClient(client, sockets);
  const tab = first.sent.find((m) => m.type === 'hello').broadcastSession;
  assert.match(tab, /^[a-f0-9]{32}$/);
  assert.equal(client.submitEntries, undefined);
  first.close(1006);
  const reconnected = client.connect();
  const next = sockets.at(-1);
  next.open();
  next.receive({ type: 'snapshot', snapshot: snapshot(1) });
  await reconnected;
  assert.equal(next.sent.find((m) => m.type === 'hello').broadcastSession, tab);
  const replacement = hostClient();
  const other = await connectClient(replacement, sockets);
  assert.notEqual(other.sent.find((m) => m.type === 'hello').broadcastSession, tab);
  client.disconnect();
  replacement.disconnect();
});

test('a restored room tells only its authenticated host when ephemeral stream links are gone', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket(),
    guest = fixture.socket(),
    stranger = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: 'f'.repeat(32) });
  await fixture.hello(guest, { role: 'guest', displayName: 'Guest' });
  const awakened = fixture.wake();
  for (const socket of [host, guest, stranger]) {
    await awakened.webSocketMessage(socket, JSON.stringify({ type: 'ping', id: 'ping-a', clientSentAt: Date.now() }));
    const response = socket.messages.at(-1);
    assert.equal(response.type, 'pong');
    assert.deepEqual(response.streamIds, socket === host ? [] : undefined);
  }
});

test('room writes and hibernation attachments exclude live grants, token pairs and overlay URLs', async (t) => {
  const site = 'https://example.test';
  const fixture = makeRoom({
    BROADCAST_ORIGIN: site,
    CHZZK_CLIENT_ID: 'mock-id',
    CHZZK_CLIENT_SECRET: 'private-client-secret',
  });
  await fixture.create();
  const host = fixture.socket();
  const tab = 'd'.repeat(32);
  const id = 'a'.repeat(32);
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: tab });
  t.after(() => fixture.room.disposeStreams());
  const request = (action, body) =>
    fixture.room.fetch(
      new Request(`${site}/internal/broadcast/chzzk/${action}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer host-secret', 'X-Room-Session': tab },
        body: JSON.stringify(body),
      })
    );
  const start = await request('authorize', { id, chat: true, donation: true });
  const { state } = await start.json();
  const proof = start.headers.get('set-cookie').split(';')[0].split('.')[1];
  const { ticket } = await (await request('callback', { proof, state, code: 'private-grant' })).json();
  const signals = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://openapi.chzzk.naver.com/auth/v1/token')
      return Response.json({
        content: { accessToken: 'private-access', refreshToken: 'private-refresh', expiresIn: 3600 },
      });
    if (url.includes('chzzk')) assert.equal(init.headers.Authorization, 'Bearer private-access');
    signals.push(init.signal);
    return new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    );
  });
  const settings = { chat: true, donation: true, multiply: false, step: 1000, cap: 4, commands: 'private-command' };
  const control = { type: 'host.broadcast', action: 'start', source: 'chzzk', id, settings };
  await sendRoom(fixture, host, { ...control, ticket });
  await sendRoom(fixture, host, {
    ...control,
    id: 'e'.repeat(32),
    settings: { ...settings, chat: false },
    source: 'toonation',
    overlay: 'https://toon.at/widget/alertbox/private-widget',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.length, 0);
  const opens = host.messages.filter((m) => m.type === 'broadcast.direct' && m.op === 'open');
  assert.equal(opens.length, 2);
  for (const { source, id, epoch } of opens) {
    await sendRoom(fixture, host, {
      type: 'host.broadcast',
      action: 'direct',
      source,
      id,
      epoch,
      packet: { op: 'rpc', seq: 1, method: source === 'chzzk' ? 'session' : 'socket', data: {} },
    });
  }
  assert.equal(signals.length, 2);
  await roster(fixture, host, 'close-qr');
  const stored = JSON.stringify(fixture.state());
  assert.ok(!stored.includes(tab));
  for (const data of [stored, JSON.stringify(host.attachment), JSON.stringify(host.messages)]) {
    for (const secret of ['private-', ticket, proof, state]) assert.ok(!data.includes(secret));
  }
  await sendRoom(fixture, host, { type: 'host.close' });
  assert.ok(signals.every((signal) => signal.aborted));
});

test('only the host may edit a current viewer within capacity, independent of donation and chat bookkeeping', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'QR' });
  const chat = entry(1, 1);
  const first = entry(1, 2, 'donation', 1, 3);
  await entries(fixture, [chat, first]);
  const [qr, viewer] = fixture.state().participants;
  const edit = (expected, marbles, participantId = viewer.participantId) => ({
    type: 'edit-broadcast',
    participantId,
    expected,
    marbles,
  });
  for (const action of [edit(2, 0), edit(2, 970), 'clear-all']) {
    await roster(fixture, guest, action);
    assert.equal(guest.messages.at(-1).code, 'not_authenticated');
  }
  for (const bad of [
    edit(2, -1),
    edit(2, 1.1),
    edit(2, 1001),
    edit(2, '4'),
    edit(0, 1),
    edit(2, 0, ''),
    edit(2, 0, {}),
    { type: 'edit-broadcast' },
  ]) {
    await roster(fixture, host, bad);
    assert.equal(host.messages.at(-1).code, 'invalid_message');
  }
  await roster(fixture, host, edit(1, 0, qr.participantId));
  assert.equal(host.messages.at(-1).code, 'stale_viewer');
  await roster(fixture, host, edit(2, 1000));
  assert.equal(host.messages.at(-1).code, 'room_full');
  assert.deepEqual(fixture.state().participants, [qr, viewer]);
  await roster(fixture, host, edit(2, 999));
  assert.equal(fixture.state().participants[1].marbles, 999);
  await roster(fixture, host, edit(999, 10));
  assert.equal((await entries(fixture, [chat, first])).added, 0);
  const second = entry(1, 3, 'donation', 1, 3);
  assert.equal((await entries(fixture, [second])).added, 1);
  await roster(fixture, host, edit(10, 0));
  assert.equal(host.messages.at(-1).code, 'stale_viewer');
  assert.equal(fixture.state().participants[1].marbles, 11);
  await roster(fixture, host, edit(11, 1));
  const third = entry(1, 4, 'donation', 3, 3);
  assert.equal((await entries(fixture, [third])).added, 1);
  const latest = fixture.state().participants[1];
  assert.deepEqual(latest, { ...viewer, marbles: 2, donationCredit: 3 });
  assert.doesNotMatch(JSON.stringify(guest.messages), /donationCredit|chatJoined|identity/);
  await sendRoom(fixture, host, { type: 'host.prepare', requestId: 'lock-edit' });
  for (const action of [edit(2, 0), edit(2, 4), 'clear-broadcast', 'clear-all', 'standby']) {
    await roster(fixture, host, action);
    assert.equal(host.messages.at(-1).code, 'round_active');
  }
  await sendRoom(fixture, host, { type: 'host.release', requestId: 'lock-edit' });
  await roster(fixture, host, edit(2, 0));
  assert.deepEqual(fixture.state().participants, [qr]);
  assert.equal((await entries(fixture, [chat, first, second, third])).added, 0);
  assert.equal((await entries(fixture, [entry(1, 5)])).added, 1);
  assert.notEqual(fixture.state().participants[1].participantId, viewer.participantId);
  await roster(fixture, host, edit(1, 0));
  assert.equal(host.messages.at(-1).code, 'stale_viewer');
  await roster(fixture, host, 'sharing');
  await roster(fixture, host, 'clear-all');
  assert.equal(host.messages.at(-1).code, 'broadcast_disabled');
  assert.equal(fixture.state().participants.length, 2);
});

test('QR photos use a bounded opt-in channel, survive hibernation and are deleted on guest departure or reset', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'Alice', avatar: guestPhoto });
  const joined = guest.messages[0];
  assert.equal(joined.type, 'joined');
  assert.equal(fixture.avatarCount(), 1);
  assert.doesNotMatch(JSON.stringify([fixture.state(), host.messages, guest.messages, guest.attachment]), /data:image/);
  const outsider = fixture.socket();
  await sendRoom(fixture, outsider, { type: 'avatar.sync' });
  assert.deepEqual(outsider.messages, []);
  const sync = JSON.stringify({ type: 'avatar.sync' });
  await fixture.room.webSocketMessage(host, sync);
  const image = { participantId: joined.participantId, image: guestPhoto };
  assert.deepEqual(host.messages.at(-1), { type: 'room.avatars', images: [image] });
  const sent = host.messages.length;
  await fixture.wake().webSocketMessage(host, sync);
  assert.equal(host.messages.length, sent);
  const second = fixture.socket();
  await fixture.hello(second, { role: 'guest', displayName: 'Bob', avatar: guestPhoto });
  assert.equal(fixture.avatarCount(), 2);
  assert.equal(host.messages.at(-2).type, 'roster.update');
  assert.equal(host.messages.at(-1).type, 'room.avatars');
  await sendRoom(fixture, second, { type: 'leave' });
  assert.equal(fixture.avatarCount(), 1);
  await entries(fixture, [entry(2, 2)]);
  fixture.room.storeAvatar(fixture.state().participants[1], guestPhoto);
  assert.equal(fixture.avatarCount(), 2);
  await roster(fixture, host, 'clear-broadcast');
  assert.equal(fixture.avatarCount(), 1);
  assert.equal(fixture.state().participants[0].displayName, 'Alice');
  assert.ok(!guest.closed);
  await roster(fixture, host, 'clear-all');
  assert.equal(fixture.avatarCount(), 0);
  assert.equal(guest.closed, true);
  assert.equal(guest.messages.at(-1).code, 'roster_cleared');
  const stale = fixture.socket();
  await fixture.hello(stale, { role: 'guest', participantId: joined.participantId, resumeToken: joined.resumeToken });
  assert.equal(stale.messages.at(-1).code, 'roster_cleared');
  const fresh = fixture.socket();
  await fixture.hello(fresh, { role: 'guest', displayName: 'Alice', avatar: guestPhoto });
  assert.equal(fresh.messages.at(-1).type, 'joined');
  assert.notEqual(fresh.messages.at(-1).participantId, joined.participantId);
  await sendRoom(fixture, host, { type: 'host.close' });
  assert.equal(fixture.avatarCount(), 0);
});

test('late profile responses only target current stream members in the same active room and host tab', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const tab = 'e'.repeat(32);
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: tab });
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'QR' });
  const { saveProfile } = fixture.room.streamsFor(tab, fixture.state()).room;
  await entries(fixture, [entry(1, 1)]);
  const [qr, first] = fixture.state().participants;
  saveProfile(qr.participantId, guestPhoto);
  assert.equal(fixture.avatarCount(), 0);
  await roster(fixture, host, 'sharing');
  saveProfile(first.participantId, guestPhoto);
  assert.equal(fixture.avatarCount(), 0);
  await roster(fixture, host, 'both');
  saveProfile(first.participantId, guestPhoto);
  assert.equal(fixture.avatarCount(), 1);
  await roster(fixture, host, 'clear-broadcast');
  await entries(fixture, [entry(1, 2)]);
  const next = fixture.state().participants[1];
  assert.notEqual(next.participantId, first.participantId);
  saveProfile(first.participantId, guestPhoto);
  assert.equal(fixture.avatarCount(), 0);
  const other = fixture.room.streamsFor('a'.repeat(32), fixture.state()).room;
  saveProfile(next.participantId, guestPhoto);
  assert.equal(fixture.avatarCount(), 0);
  other.saveProfile(next.participantId, guestPhoto);
  assert.equal(fixture.avatarCount(), 1);
  await sendRoom(fixture, host, { type: 'host.close' });
  other.saveProfile(next.participantId, guestPhoto);
  assert.equal(fixture.avatarCount(), 0);
});

test('avatar admission and delivery reject arbitrary URLs, oversized payloads and non-participant senders', () => {
  const { parseRoomClientMessage, parseRoomServerMessage } = loadTypeScriptModule('src/sharedRoomProtocol.ts');
  const { isQrAvatar, AVATAR_PAGE_SIZE } = loadTypeScriptModule('src/roomAvatar.ts');
  const hello = {
    type: 'hello',
    protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
    role: 'guest',
    displayName: 'Photo',
    avatar: guestPhoto,
  };
  assert.ok(parseRoomClientMessage(hello));
  for (const invalid of [
    { role: 'host' },
    { participantId: '123' },
    { resumeToken: '456' },
    { displayName: undefined },
  ])
    assert.equal(parseRoomClientMessage({ ...hello, ...invalid }), null);
  const raw = Buffer.from(guestPhoto.split(',')[1], 'base64');
  const sizeOffset = raw.indexOf(Buffer.from([255, 192]));
  assert.ok(sizeOffset > 0);
  raw[sizeOffset + 6] = 70;
  assert.equal(isQrAvatar(`data:image/jpeg;base64,${raw.toString('base64')}`), false);
  assert.equal(isQrAvatar(guestPhoto.slice(0, -4)), false);
  for (const image of [
    'https://example.org/file.jpg',
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:text/html;base64,QQ==',
    `data:image/jpeg;base64,${'x'.repeat(100000)}`,
    '',
    null,
  ]) {
    assert.equal(parseRoomClientMessage({ ...hello, avatar: image }), null);
    assert.equal(parseRoomServerMessage({ type: 'room.avatars', images: [{ participantId: 'abc', image }] }), null);
  }
  const page = {
    type: 'room.avatars',
    images: Array.from({ length: AVATAR_PAGE_SIZE }, (_, i) => ({ participantId: `m-${i}`, image: guestPhoto })),
    more: true,
  };
  assert.deepEqual(parseRoomServerMessage(page), page);
  assert.equal(parseRoomClientMessage(page), null);
  assert.equal(parseRoomServerMessage({ ...page, images: page.images.concat(page.images[0]) }), null);
});

test('avatar pages are stable, advance on one socket and stay below the message limit even with large profiles', async () => {
  const { SHARED_ROOM_MAX_MESSAGE_BYTES } = loadTypeScriptModule('src/sharedRoomProtocol.ts');
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  await entries(
    fixture,
    Array.from({ length: 30 }, (_, i) => entry(i, i, 'chat', 1, 1, `viewer${i}`))
  );
  const members = fixture.state().participants;
  const photo = `data:image/jpeg;base64,${Buffer.alloc(65536).toString('base64')}`;
  for (const m of members) fixture.room.storeAvatar(m, photo);
  const ids = [];
  let page;
  do {
    await fixture.wake().webSocketMessage(host, JSON.stringify({ type: 'avatar.sync' }));
    page = host.messages.at(-1);
    assert.equal(page.type, 'room.avatars');
    assert.ok(JSON.stringify(page).length < SHARED_ROOM_MAX_MESSAGE_BYTES);
    ids.push(...page.images.map((item) => item.participantId));
    assert.ok(ids.length <= members.length);
  } while (page.more);
  assert.deepEqual(
    ids,
    members.map((m) => m.participantId)
  );
  const count = host.messages.length;
  await fixture.wake().webSocketMessage(host, JSON.stringify({ type: 'avatar.sync' }));
  assert.equal(host.messages.length, count);
});

test('a reset confirmed against an older roster leaves new participants and pending connections untouched', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  await entries(fixture, [entry(1, 1)]);
  const revision = fixture.state().revision;
  const guest = fixture.socket();
  await fixture.hello(guest, { role: 'guest', displayName: 'Late' });
  await entries(fixture, [entry(1, 2, 'donation', 2, 10)]);
  const updated = fixture.state();
  for (const action of ['clear-broadcast', 'clear-all']) {
    await sendRoom(fixture, host, { type: 'host.roster', action, expectedRevision: revision });
    assert.equal(host.messages.at(-1).code, 'stale_roster');
    assert.equal(host.messages.at(-2).snapshot.revision, updated.revision);
    assert.deepEqual(fixture.state(), updated);
    assert.ok(!guest.closed);
  }
  await sendRoom(fixture, host, { type: 'host.roster', action: 'clear-all', expectedRevision: -1 });
  assert.equal(host.messages.at(-1).code, 'invalid_message');
  await sendRoom(fixture, host, { type: 'host.roster', action: 'clear-all', expectedRevision: updated.revision });
  assert.equal(fixture.state().participants.length, 0);
  assert.equal(guest.closed, true);
  assert.equal((await entries(fixture, [entry(1, 1), entry(1, 2, 'donation', 2, 10)])).added, 0);
  assert.equal((await entries(fixture, [entry(1, 3)])).added, 1);
});

test('a late leave from a replaced connection cannot evict the resumed guest', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const old = fixture.socket();
  await fixture.hello(old, { role: 'guest', displayName: 'Alice' });
  const { participantId, resumeToken } = old.messages.at(-1);
  const current = fixture.socket();
  await fixture.hello(current, { role: 'guest', participantId, resumeToken });
  assert.equal(current.messages.at(-1).type, 'joined');
  assert.equal(old.closed, true);
  await sendRoom(fixture, old, { type: 'leave' });
  assert.deepEqual(
    fixture.state().participants.map((member) => member.participantId),
    [participantId]
  );
  assert.equal(old.attachment.authenticated, false);
  await sendRoom(fixture, current, { type: 'leave' });
  assert.equal(fixture.state().participants.length, 0);
});

test('a colliding guest sync ID cannot corrupt a room or misroute a catch-up sample', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket(),
    first = fixture.socket(),
    second = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', supportsPhysicsTickCatchUp: true });
  await fixture.hello(first, { role: 'guest', displayName: 'Alice', supportsPhysicsTickCatchUp: true });
  await fixture.hello(second, { role: 'guest', displayName: 'Bob', supportsPhysicsTickCatchUp: true });
  await sendRoom(fixture, host, { type: 'host.schedule', requestId: 'schedule', replay, playback });
  const { roundId, startAt } = fixture.state().scheduledRound;
  const originalNow = Date.now;
  try {
    Date.now = () => startAt + 1;
    await fixture.room.alarm();
    const request = { type: 'guest.sync-request', requestId: 'local-1', roundId };
    await sendRoom(fixture, first, request);
    await sendRoom(fixture, first, request);
    await sendRoom(fixture, second, request);
    assert.deepEqual(
      fixture.state().pendingSyncRequests.map((item) => item.participantId),
      [first.attachment.participantId]
    );
    assert.equal(second.messages.at(-1).type, 'round.catchup-failed');
    assert.equal(host.messages.filter((frame) => frame.type === 'round.sync-request').length, 1);
    const restarted = fixture.wake();
    await restarted.webSocketMessage(
      host,
      JSON.stringify({
        ...request,
        type: 'host.sync-response',
        physicsTick: 100,
        sampledAt: Date.now(),
        playback,
        playbackSequence: 0,
      })
    );
    assert.equal(first.messages.at(-1).type, 'round.catchup');
    assert.ok(!second.messages.some((frame) => frame.type === 'round.catchup'));
    assert.equal(fixture.state().pendingSyncRequests.length, 0);
  } finally {
    Date.now = originalNow;
  }
});

test('an attachment write failure cannot replace a host or leave an unreachable guest', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  const auth = { role: 'host', hostToken: 'host-secret' };
  await fixture.hello(host, auth);
  for (const hello of [auth, { role: 'guest', displayName: 'Alice' }]) {
    const broken = fixture.socket();
    broken.serializeAttachment = () => {
      throw new Error('cannot serialize');
    };
    await fixture.hello(broken, hello);
    assert.equal(broken.closed, true);
    assert.equal(broken.messages.length, 0);
  }
  assert.ok(!host.closed);
  assert.equal(fixture.state().participants.length, 0);
  await fixture.hello(fixture.socket(), { role: 'guest', displayName: 'Alice' });
  assert.equal(host.messages.at(-1).type, 'roster.update');
});

test('late alarm cleanup failure never recreates expired data over a replacement room', async () => {
  const gate = Promise.withResolvers();
  const called = Promise.withResolvers();
  const fixture = makeRoom(
    {},
    {
      deleteAlarm() {
        called.resolve();
        return gate.promise;
      },
    }
  );
  await fixture.create();
  const old = fixture.socket();
  await fixture.hello(old, { role: 'guest', displayName: 'Old' });
  fixture.persist({ ...fixture.state(), expiresAt: 1 });
  const expiring = fixture.room.alarm();
  await called.promise;
  assert.equal(old.closed, true);
  assert.equal(old.attachment.authenticated, false);
  assert.equal((await fixture.create()).status, 200);
  const current = fixture.socket();
  await fixture.hello(current, { role: 'guest', displayName: 'New' });
  const replacement = fixture.state();
  assert.deepEqual(
    replacement.participants.map((m) => m.displayName),
    ['New']
  );
  gate.reject(new Error('alarm cleanup'));
  await assert.rejects(expiring, /alarm cleanup/);
  assert.deepEqual(fixture.state(), replacement);
  await fixture.wake().alarm();
  assert.deepEqual(fixture.state(), replacement);
});

test('failed avatar deletion rolls back the roster before any guest or observer is notified', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  const guest = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  await fixture.hello(guest, { role: 'guest', displayName: 'Alice', avatar: guestPhoto });
  const previous = fixture.state();
  const notices = guest.messages.length;
  fixture.failWrites(/^DELETE FROM room_avatars/);
  await fixture.room.webSocketMessage(host, JSON.stringify({ type: 'host.roster', action: 'clear-all' }));
  assert.equal(host.messages.at(-1).code, 'room_unavailable');
  assert.deepEqual(fixture.state(), previous);
  assert.equal(guest.messages.length, notices);
  assert.equal(guest.attachment.authenticated, true);
  assert.equal(fixture.avatarCount(), 1);
  fixture.failWrites(null);
  // A second command must see the previous revision in memory as well as on disk.
  await fixture.room.webSocketMessage(
    host,
    JSON.stringify({ type: 'host.roster', action: 'clear-all', expectedRevision: previous.revision })
  );
  assert.equal(fixture.state().participants.length, 0);
  assert.equal(fixture.avatarCount(), 0);
  assert.equal(guest.closed, true);
});

test('failed photo insertion cannot acknowledge or persist a partial admission', async () => {
  const fixture = makeRoom();
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  const guest = fixture.socket();
  const count = host.messages.length;
  fixture.failWrites(/INSERT OR REPLACE INTO room_avatars/);
  await fixture.hello(guest, { role: 'guest', displayName: 'Alice', avatar: guestPhoto });
  assert.equal(guest.attachment.authenticated, false);
  assert.equal(
    guest.messages.some((m) => m.type === 'joined'),
    false
  );
  assert.equal(host.messages.length, count);
  assert.equal(fixture.state().participants.length, 0);
  assert.equal(fixture.avatarCount(), 0);
  fixture.failWrites(null);
  await fixture.hello(guest, { role: 'guest', displayName: 'Alice', avatar: guestPhoto });
  assert.equal(fixture.state().participants.length, 1);
  assert.equal(fixture.avatarCount(), 1);
});

test('legacy orphaned avatar rows never reach a new subscriber, even across a whole stale page', async () => {
  const fixture = makeRoom();
  await fixture.create();
  await entries(
    fixture,
    Array.from({ length: 26 }, (_, i) => entry(i, i, 'chat', 1, 1, `viewer${i}`))
  );
  const before = fixture.state();
  for (const member of before.participants) fixture.room.storeAvatar(member, guestPhoto);
  const retained = before.participants.slice(-2);
  // Simulate an old partial write where a row belongs to a replaced participant.
  retained[0] = { ...retained[0], participantId: 'replacement' };
  fixture.persist({ ...before, participants: retained });
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  await fixture.room.webSocketMessage(host, JSON.stringify({ type: 'avatar.sync' }));
  const page = host.messages.at(-1);
  assert.equal(page.type, 'room.avatars');
  assert.deepEqual(
    page.images.map((r) => r.participantId),
    [retained[1].participantId]
  );
  assert.equal(page.more, undefined);
});

test('leaving revokes guest delivery before a delayed expiry alarm can race a new admission', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const delay = Promise.withResolvers();
  let slow = false;
  const fixture = makeRoom(
    {},
    {
      setAlarm() {
        if (slow) return delay.promise;
      },
    }
  );
  await fixture.create();
  const host = fixture.socket(),
    guest = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  await fixture.hello(guest, { role: 'guest', displayName: 'Alice' });
  now += 1000;
  slow = true;
  const leaving = sendRoom(fixture, guest, { type: 'leave' });
  const count = guest.messages.length;
  now += 1000;
  slow = false;
  await fixture.hello(fixture.socket(), { role: 'guest', displayName: 'Bob' });
  delay.resolve();
  await leaving;
  assert.equal(guest.messages.length, count);
  assert.equal(guest.closed, true);
  assert.equal(host.messages.at(-1).type, 'roster.update');
  assert.equal(host.messages.at(-1).members[0].displayName, 'Bob');
});

test('a delayed scheduling alarm never publishes a scheduled round after cancellation', async () => {
  const gate = Promise.withResolvers();
  let slow = false;
  const fixture = makeRoom(
    {},
    {
      setAlarm() {
        if (slow) return gate.promise;
      },
    }
  );
  await fixture.create();
  const host = fixture.socket();
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret' });
  await fixture.hello(fixture.socket(), { role: 'guest', displayName: 'Alice' });
  slow = true;
  const scheduling = sendRoom(fixture, host, { type: 'host.schedule', requestId: 'scheduled', replay, playback });
  const { roundId } = fixture.state().scheduledRound;
  slow = false;
  await sendRoom(fixture, host, { type: 'host.cancel', roundId });
  gate.resolve();
  await scheduling;
  const index = host.messages.findIndex((m) => m.type === 'round.cancelled');
  assert.ok(index >= 0);
  assert.equal(
    host.messages
      .slice(index + 1)
      .some((m) => m.type === 'round.scheduled' || m.snapshot?.scheduledRound?.status === 'scheduled'),
    false
  );
});

test('a live browser receipt survives two room wakes without reauth or leaking the vault proof to QR', async (t) => {
  const site = 'https://example.test';
  let proof;
  const vault = {
    async remember(secret) {
      proof = secret;
    },
  };
  const fixture = makeRoom({ BROADCAST_ORIGIN: site, BROADCAST_VAULT: { getByName: () => vault } });
  await fixture.create();
  const host = fixture.socket(),
    guest = fixture.socket();
  const tab = 'd'.repeat(32),
    id = 'a'.repeat(32);
  await fixture.hello(host, { role: 'host', hostToken: 'host-secret', broadcastSession: tab });
  await fixture.hello(guest, { role: 'guest', displayName: 'QR' });
  const base = { type: 'host.broadcast', source: 'toonation', id };
  const settings = { chat: false, donation: true, multiply: true, step: 1000, cap: 4, commands: '!join' };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{"payload":"sample-session"}'));
  await sendRoom(fixture, host, {
    ...base,
    action: 'start',
    settings,
    overlay: 'https://toon.at/widget/alertbox/sample',
  });
  await new Promise((resolve) => setImmediate(resolve));
  const { epoch } = host.messages.find((m) => m.op === 'open');
  const direct = (packet) => ({ ...base, action: 'direct', epoch, packet });
  await sendRoom(fixture, host, direct({ op: 'rpc', method: 'socket', seq: 1, data: {} }));
  await new Promise((resolve) => setImmediate(resolve));
  await sendRoom(fixture, host, direct({ op: 'ready' }));
  const response = await fixture.room.fetch(
    new Request(`${site}/internal/broadcast/toonation/remember`, {
      method: 'POST',
      headers: { Authorization: 'Bearer host-secret', 'X-Room-Session': tab },
      body: JSON.stringify({ id }),
    })
  );
  assert.equal(response.status, 204);
  assert.equal(proof.length, 43);
  assert.ok(host.attachment.privateStreams.includes(proof));
  const event = direct({
    op: 'event',
    event: { type: 'donation', userId: 'viewer', eventId: 'receipt:123', displayName: 'Viewer', amount: 2000 },
  });
  for (let i = 0; i < 2; i++) {
    const room = fixture.wake();
    await sendRoom({ room }, guest, event);
    assert.equal(guest.messages.at(-1).code, 'not_authenticated');
    await sendRoom({ room }, host, event);
    await room.streams.flush();
    assert.equal(fixture.state().participants.find((p) => p.source === 'toonation')?.marbles, 2);
    assert.equal(fetch.mock.callCount(), 1);
  }
  assert.ok(!JSON.stringify([fixture.state(), guest.attachment, guest.messages, host.messages]).includes(proof));
  assert.ok(!JSON.stringify(guest.messages).includes('sample-session'));
});
