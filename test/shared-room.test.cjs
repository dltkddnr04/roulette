const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { RoomDurableObject } = loadTypeScriptModule('src/roomDurableObject.ts');
const { SHARED_ROOM_PROTOCOL_VERSION, ROOM_VERSION_ERROR } = loadTypeScriptModule('src/sharedRoomProtocol.ts');
const { SharedRoomClient } = loadTypeScriptModule('src/sharedRoomClient.ts');
const roomCode = 'ABCDEFGHJK';

function makeRoom() {
  let value;
  const sockets = [];
  const state = {
    storage: {
      sql: {
        exec(query, ...bindings) {
          if (query.startsWith('SELECT')) return value === undefined ? [] : [{ value }];
          if (query.startsWith('INSERT')) value = bindings[1];
          if (query.startsWith('DELETE')) value = undefined;
          return [];
        },
      },
      setAlarm() {},
      deleteAlarm() {},
    },
    acceptWebSocket(socket) {
      sockets.push(socket);
    },
    getWebSockets() {
      return sockets.filter((socket) => !socket.closed);
    },
  };
  const room = new RoomDurableObject(state);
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
  function create() {
    return room.fetch(
      new Request('https://example.test/internal/create', {
        method: 'POST',
        body: JSON.stringify({ roomCode, hostToken: 'host-secret', expiresAt: Date.now() + 86_400_000 }),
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
    room,
    socket,
    create,
    hello,
    state: () => JSON.parse(value),
    persist(record) {
      value = JSON.stringify(record);
    },
    wake() {
      return new RoomDurableObject(state);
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
  assert.equal(host.messages.at(-1).snapshot.participants.length, 3);
  assert.equal(first.messages.at(-1).snapshot.participants.length, 3);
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
