const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { transactionSync } = require('./sqlite-transaction.cjs');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { SHARED_ROOM_PROTOCOL_VERSION } = loadTypeScriptModule('src/sharedRoomProtocol.ts');

function fixture(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const alarms = [];
  class Streams {
    constructor(tab, _env, _room, _notify, checkpoint) {
      this.tab = tab;
      this.checkpoint = checkpoint;
    }
    snapshot() {
      return 'private-snapshot';
    }
    wake() {}
    watchdog(value) {
      calls.push(value);
    }
    auxiliaryIds() {
      return [];
    }
    activeIds() {
      return [];
    }
    connected() {}
    dispose() {}
  }
  const { RoomDurableObject } = loadTypeScriptModule('src/roomDurableObject.ts', {
    './broadcast/server/room': { RoomStreams: Streams },
  });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sockets = [];
  const state = {
    storage: {
      sql: { exec: (query, ...bindings) => db.prepare(query).all(...bindings) },
      transactionSync: transactionSync(db),
      setAlarm: (at) => alarms.push(at),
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
  const host = {
    send() {},
    close() {
      this.closed = true;
    },
    serializeAttachment(value) {
      this.attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return this.attachment;
    },
  };
  state.acceptWebSocket(host);
  const message = (value) => room.webSocketMessage(host, JSON.stringify(value));
  return {
    host,
    alarms,
    calls,
    message,
    get now() {
      return now;
    },
    advance(ms) {
      now += ms;
    },
    get room() {
      return room;
    },
    wake() {
      room = new RoomDurableObject(state);
    },
    async init() {
      const response = await room.fetch(
        new Request('https://example.test/internal/create', {
          method: 'POST',
          body: JSON.stringify({
            roomCode: 'ABCDEFGHJK',
            hostToken: 'host-secret',
            expiresAt: now + 86400000,
            mode: 'broadcast',
          }),
        })
      );
      assert.equal(response.status, 200);
      await message({
        type: 'hello',
        protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
        role: 'host',
        hostToken: 'host-secret',
        broadcastSession: 'b'.repeat(32),
      });
      const streams = room.streamsFor('b'.repeat(32), room.storage.read());
      streams.checkpoint();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('broadcast watchdog survives hibernation and stops after five minutes', async (t) => {
  const f = fixture(t);
  await f.init();
  const start = f.now;
  assert.equal(f.host.attachment.lastBroadcastPingAt, start);
  assert.equal(f.alarms.at(-1), start + 75000);
  f.advance(75000);
  f.wake();
  await f.room.alarm();
  assert.deepEqual(f.calls, [true]);
  assert.equal(f.host.attachment.broadcastWatchdog, 'running');
  assert.equal(f.alarms.at(-1), start + 300000);
  f.advance(225000);
  f.wake();
  await f.room.alarm();
  assert.deepEqual(f.calls, [true, false]);
  assert.equal(f.host.attachment.broadcastWatchdog, 'stopped');
});

test('normal pings avoid durable alarm writes and recovery reschedules the watchdog', async (t) => {
  const f = fixture(t);
  await f.init();
  const writes = f.alarms.length;
  f.advance(1000);
  await f.message({ type: 'ping', id: 'ping-1', clientSentAt: f.now });
  assert.equal(f.alarms.length, writes);
  f.advance(75000);
  await f.room.alarm();
  assert.deepEqual(f.calls, [true]);
  f.advance(1000);
  await f.message({ type: 'ping', id: 'ping-2', clientSentAt: f.now });
  assert.equal(f.host.attachment.broadcastWatchdog, undefined);
  assert.equal(f.alarms.at(-1), f.now + 75000);
  assert.deepEqual(f.calls, [true]);
  f.advance(75000);
  await f.room.alarm();
  assert.deepEqual(f.calls, [true, true]);
});

test('an explicitly hidden tab survives Safari suspension and still has a finite cleanup deadline', async (t) => {
  const f = fixture(t);
  await f.init();
  f.room.streams.checkpoint(true);
  const start = f.now;
  assert.equal(f.alarms.at(-1), start + 3600000);
  f.advance(1000);
  await f.message({ type: 'ping', id: 'ping-3', clientSentAt: f.now });
  f.advance(345000);
  f.wake();
  await f.room.alarm();
  assert.deepEqual(f.calls, []);
  assert.equal(f.host.attachment.broadcastWatchdog, 'hidden');
  assert.equal(f.alarms.at(-1), start + 3601000);
  f.advance(3600000 - 345000);
  await f.room.alarm();
  assert.deepEqual(f.calls, [false]);
  assert.equal(f.host.attachment.broadcastWatchdog, 'stopped');
});
