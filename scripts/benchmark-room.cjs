// Measure server work through the public handlers. The sockets count deliveries
// without parsing at the receiving end. This is not a Cloudflare billing model.
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { transactionSync } = require('../test/sqlite-transaction.cjs');

const rootIndex = process.argv.indexOf('--root');
if (rootIndex >= 0) process.chdir(path.resolve(process.argv[rootIndex + 1]));
const { loadTypeScriptModule: load } = require(path.resolve('test/load-typescript.cjs'));
const { RoomDurableObject } = load('src/roomDurableObject.ts');
const { SHARED_ROOM_PROTOCOL_VERSION: protocolVersion } = load('src/sharedRoomProtocol.ts');

const { admitEntries } = load('src/broadcast/server/enrollment.ts');
const { MAX_ENTRY_BATCH } = load('src/broadcast/platforms.ts');

const guestCount = 200;
const pings = 1000;
const rounds = 7;
const now = 1_800_000_000_000;

async function workload() {
  const db = new DatabaseSync(':memory:');
  const sockets = [];
  const calls = { selects: 0, changes: 0, setAlarm: 0, deliveries: 0, bytes: 0 };
  const state = {
    storage: {
      transactionSync: transactionSync(db),
      sql: {
        exec(query, ...values) {
          if (/^\s*SELECT/i.test(query)) calls.selects++;
          if (/^\s*(?:INSERT|DELETE|UPDATE)/i.test(query)) calls.changes++;
          return db.prepare(query).all(...values);
        },
      },
      setAlarm() {
        calls.setAlarm++;
      },
    },
    getWebSockets: () => sockets,
  };
  let clock = now;
  const original = Date.now;
  Date.now = () => clock;
  try {
    const room = new RoomDurableObject(state);
    const hostToken = 'host-token';
    const created = await room.fetch(
      new Request('https://example.test/internal/create', {
        method: 'POST',
        body: JSON.stringify({ roomCode: 'ABCDEFGHJK', hostToken, mode: 'both', expiresAt: now + 86400000 }),
      })
    );
    assert.equal(created.status, 200);
    const send = (peer, data) => room.webSocketMessage(peer, JSON.stringify(data));
    const join = async (data) => {
      const peer = {
        send(payload) {
          calls.deliveries++;
          calls.bytes += Buffer.byteLength(payload);
          if (payload.startsWith('{"type":"error"')) this.error = JSON.parse(payload);
        },
        serializeAttachment(value) {
          this.attachment = value;
        },
        deserializeAttachment() {
          return this.attachment;
        },
      };
      sockets.push(peer);
      await send(peer, { type: 'hello', protocolVersion, ...data });
      assert.equal(peer.attachment?.authenticated, true);
      return peer;
    };
    const host = await join({ role: 'host', hostToken });
    const start = performance.now();
    for (let i = 0; i < guestCount; i++) {
      clock += 50;
      await join({ role: 'guest', displayName: `손님 ${i}` });
    }
    const afterJoins = performance.now();
    const prior = { ...calls };
    for (let i = 0; i < pings; i++) {
      await send(sockets[i % sockets.length], { type: 'ping', id: `p${i}`, clientSentAt: clock });
    }
    const afterPings = performance.now();
    assert.equal(calls.deliveries, prior.deliveries + pings);
    assert.equal(calls.selects, prior.selects);
    assert.equal(calls.changes, prior.changes);
    for (let i = 0; i < 20; i++) {
      await send(host, { type: 'host.roster', action: i % 2 === 0 ? 'close-qr' : 'open-qr' });
    }
    const afterEdits = performance.now();
    const persisted = JSON.parse(db.prepare('SELECT value FROM room_state').get().value);
    for (const socket of sockets) assert.equal(socket.error, undefined);
    assert.equal(persisted.participants.length, guestCount);
    assert.equal(persisted.joinsOpen, true);
    assert.equal(calls.deliveries, 1 + (guestCount * (guestCount + 3)) / 2 + pings + sockets.length * 20);
    return { joinsMs: afterJoins - start, pingsMs: afterPings - afterJoins, editsMs: afterEdits - afterPings, calls };
  } finally {
    Date.now = original;
    db.close();
  }
}

// Use real batch boundaries and a fresh roster. The collision run exercises
// the maximum legal number of accounts requesting one visible nickname.
function enrollment(sharedName) {
  const entries = Array.from({ length: 1000 }, (_, i) => ({
    source: 'twitch',
    identity: String(i).padStart(64, '0'),
    eventId: String(i).padStart(64, '0'),
    kind: 'chat',
    count: 1,
    cap: 1,
    displayName: sharedName ? 'Viewer' : `Viewer ${i}`,
  }));
  const samples = [];
  for (let round = 0; round <= rounds; round++) {
    const state = { participants: [], chatIds: [], donationIds: [], nextParticipantOrder: 1 };
    const start = performance.now();
    for (let i = 0; i < entries.length; i += MAX_ENTRY_BATCH) {
      admitEntries(state, entries.slice(i, i + MAX_ENTRY_BATCH), now, () => String(state.nextParticipantOrder));
    }
    if (round) samples.push(performance.now() - start);
    assert.equal(state.participants.length, 1000);
    assert.equal(new Set(state.participants.map((p) => p.displayName)).size, 1000);
    if (sharedName) assert.equal(state.participants.at(-1).displayName, 'Viewer (Twitch 999)');
  }
  return Number(samples.sort((a, b) => a - b)[Math.floor(rounds / 2)].toFixed(3));
}

async function main() {
  await workload();
  const samples = [];
  for (let i = 0; i < rounds; i++) samples.push(await workload());
  const calls = samples[0].calls;
  for (const sample of samples) assert.deepEqual(sample.calls, calls);
  const median = (key) =>
    Number(
      samples
        .map((sample) => sample[key])
        .sort((a, b) => a - b)
        [Math.floor(rounds / 2)].toFixed(3)
    );
  console.log(
    JSON.stringify(
      {
        guestCount,
        pings,
        edits: 20,
        rounds,
        joinsMs: median('joinsMs'),
        pingsMs: median('pingsMs'),
        editsMs: median('editsMs'),
        uniqueNicknamesMs: enrollment(false),
        sameNicknameMs: enrollment(true),
        calls,
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
