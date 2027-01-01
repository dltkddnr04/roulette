const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { transactionSync } = require('./sqlite-transaction.cjs');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { RoomDurableObject } = loadTypeScriptModule('src/roomDurableObject.ts');
const { SHARED_ROOM_PROTOCOL_VERSION: protocolVersion } = loadTypeScriptModule('src/sharedRoomProtocol.ts');

function fixture() {
  const db = new DatabaseSync(':memory:');
  const sockets = [];
  const state = {
    storage: {
      sql: { exec: (query, ...bindings) => db.prepare(query).all(...bindings) },
      transactionSync: transactionSync(db),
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
  let room = new RoomDurableObject(state);
  function socket() {
    const value = {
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
    state.acceptWebSocket(value);
    return value;
  }
  function send(socket, message) {
    return room.webSocketMessage(socket, JSON.stringify(message));
  }
  function hello(socket, fields) {
    return send(socket, { type: 'hello', protocolVersion, ...fields });
  }
  return {
    db,
    socket,
    send,
    hello,
    get room() {
      return room;
    },
    wake() {
      room = new RoomDurableObject(state);
    },
    read() {
      return JSON.parse(db.prepare('SELECT value FROM room_state WHERE id = 1').get().value);
    },
    async create() {
      const response = await room.fetch(
        new Request('https://example.test/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomCode: 'ABCDEFGHJK',
            hostToken: 'host-secret',
            mode: 'both',
            expiresAt: Date.now() + 86400000,
          }),
        })
      );
      assert.equal(response.status, 200);
    },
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

async function runningRoom(f) {
  await f.create();
  const host = f.socket(),
    guest = f.socket();
  await f.hello(host, { role: 'host', hostToken: 'host-secret', supportsPhysicsTickCatchUp: true });
  await f.hello(guest, { role: 'guest', displayName: 'Alice', supportsPhysicsTickCatchUp: true });
  const { participantId, resumeToken } = guest.messages.find((message) => message.type === 'joined');
  await f.send(host, { type: 'host.schedule', requestId: 'schedule', replay, playback });
  const { roundId, startAt } = f.read().scheduledRound;
  const originalNow = Date.now;
  Date.now = () => startAt + 1;
  try {
    await f.room.alarm();
  } catch (error) {
    Date.now = originalNow;
    throw error;
  }
  return {
    host,
    guest,
    participantId,
    resumeToken,
    roundId,
    restoreClock: () => {
      Date.now = originalNow;
    },
  };
}

test('a resumed guest can request a fresh catch-up after the previous reply arrived offline', async () => {
  const f = fixture();
  let running;
  try {
    running = await runningRoom(f);
    const { host, guest, participantId, resumeToken, roundId } = running;
    await f.send(guest, { type: 'guest.sync-request', requestId: 'old', roundId });
    await f.room.webSocketClose(guest);
    f.wake();
    await f.send(host, {
      type: 'host.sync-response',
      requestId: 'old',
      roundId,
      physicsTick: 100,
      sampledAt: Date.now(),
      playback,
      playbackSequence: 0,
    });
    const resumed = f.socket();
    await f.hello(resumed, { role: 'guest', participantId, resumeToken, supportsPhysicsTickCatchUp: true });
    assert.equal(resumed.messages.at(-1).type, 'joined');
    await f.send(resumed, { type: 'guest.sync-request', requestId: 'new', roundId });
    assert.equal(host.messages.filter((message) => message.type === 'round.sync-request').at(-1).requestId, 'new');
    await f.send(host, {
      type: 'host.sync-response',
      requestId: 'new',
      roundId,
      physicsTick: 101,
      sampledAt: Date.now(),
      playback,
      playbackSequence: 0,
    });
    assert.equal(resumed.messages.at(-1).type, 'round.catchup');
    assert.equal(resumed.messages.at(-1).requestId, 'new');
    assert.deepEqual(f.read().pendingSyncRequests, []);
  } finally {
    running?.restoreClock();
    f.db.close();
  }
});

test('replacing the host retires requests sent to the previous host', async () => {
  const f = fixture();
  let running;
  try {
    running = await runningRoom(f);
    const { host, guest, roundId } = running;
    await f.send(guest, { type: 'guest.sync-request', requestId: 'old', roundId });
    const replacement = f.socket();
    await f.hello(replacement, { role: 'host', hostToken: 'host-secret', supportsPhysicsTickCatchUp: true });
    assert.equal(host.closed, true);
    const failed = guest.messages.find(
      (message) => message.type === 'round.catchup-failed' && message.requestId === 'old'
    );
    assert.equal(failed?.reason, 'host_unavailable');
    await f.send(guest, { type: 'guest.sync-request', requestId: 'new', roundId });
    assert.equal(
      replacement.messages.filter((message) => message.type === 'round.sync-request').at(-1)?.requestId,
      'new'
    );
  } finally {
    running?.restoreClock();
    f.db.close();
  }
});

test('a resume waiting for credentials cannot restore a guest who left', async () => {
  const f = fixture();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const crypto = globalThis.crypto;
  let release;
  try {
    await f.create();
    const guest = f.socket();
    await f.hello(guest, { role: 'guest', displayName: 'Alice' });
    const { participantId, resumeToken } = guest.messages.at(-1);
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        getRandomValues: crypto.getRandomValues.bind(crypto),
        subtle: {
          async digest(...args) {
            await new Promise((resolve) => {
              release = resolve;
            });
            return crypto.subtle.digest(...args);
          },
        },
      },
    });
    const resumed = f.socket();
    const pending = f.hello(resumed, { role: 'guest', participantId, resumeToken });
    assert.equal(typeof release, 'function');
    await f.send(guest, { type: 'leave' });
    f.wake();
    release();
    await pending;
    assert.equal(resumed.messages.at(-1).code, 'roster_cleared');
    assert.deepEqual(f.read().participants, []);
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor);
    f.db.close();
  }
});

test('a guest reconnect invalidates the old request even when the host has not answered yet', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const { host, guest, participantId, resumeToken, roundId, restoreClock } = await runningRoom(f);
  t.after(restoreClock);
  await f.send(guest, { type: 'guest.sync-request', requestId: 'first', roundId });
  const peer = f.socket();
  await f.hello(peer, { role: 'guest', displayName: 'Bob', supportsPhysicsTickCatchUp: true });
  await f.send(peer, { type: 'guest.sync-request', requestId: 'independent', roundId });
  const resumed = f.socket();
  await f.hello(resumed, { role: 'guest', participantId, resumeToken, supportsPhysicsTickCatchUp: true });
  assert.ok(guest.closed);
  await f.send(resumed, { type: 'guest.sync-request', requestId: 'second', roundId });
  const pending = () => f.read().pendingSyncRequests.map((p) => p.requestId);
  assert.deepEqual(pending(), ['independent', 'second']);
  f.wake();
  await f.send(host, {
    type: 'host.sync-response',
    requestId: 'first',
    roundId,
    physicsTick: 100,
    sampledAt: Date.now(),
    playback,
    playbackSequence: 0,
  });
  assert.deepEqual(pending(), ['independent', 'second']);
  assert.equal(
    resumed.messages.some((m) => m.type === 'round.catchup'),
    false
  );
});

for (const role of ['host', 'guest']) {
  test(`${role} replacement is not published or authenticated if sync cleanup cannot commit`, async (t) => {
    const f = fixture();
    t.after(() => f.db.close());
    const { host, guest, participantId, resumeToken, roundId, restoreClock } = await runningRoom(f);
    t.after(restoreClock);
    await f.send(guest, { type: 'guest.sync-request', requestId: 'old', roundId });
    const replacement = f.socket();
    const previous = role === 'host' ? host : guest;
    const params = role === 'host' ? { role, hostToken: 'host-secret' } : { role, participantId, resumeToken };
    f.db.exec(`CREATE TRIGGER blocked BEFORE INSERT ON room_state BEGIN SELECT RAISE(ABORT, 'write failure'); END;`);
    await f.hello(replacement, { ...params, supportsPhysicsTickCatchUp: true });
    assert.equal(replacement.messages.at(-1)?.code, 'room_unavailable');
    assert.notEqual(replacement.attachment?.authenticated, true);
    assert.ok(!previous.closed);
    assert.equal(f.read().pendingSyncRequests.length, 1);
    assert.equal(
      guest.messages.some((m) => m.type === 'round.catchup-failed'),
      false
    );
    f.db.exec('DROP TRIGGER blocked');
    await f.send(host, {
      type: 'host.sync-response',
      requestId: 'old',
      roundId,
      physicsTick: 100,
      sampledAt: Date.now(),
      playback,
      playbackSequence: 0,
    });
    assert.equal(guest.messages.at(-1).type, 'round.catchup');
  });
}
