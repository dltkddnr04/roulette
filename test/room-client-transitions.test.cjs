const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { SharedRoomClient } = loadTypeScriptModule('src/sharedRoomClient.ts');

const code = 'ABCDEFGHJK';
const replay = {
  version: 1,
  seed: 's',
  mapIndex: 0,
  participants: ['A'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: true,
};
const playback = { speed: 1, fastForward: false };
const round = {
  roundId: 'r',
  sequence: 1,
  replay,
  startAt: 100,
  status: 'scheduled',
  playback,
  playbackEffectiveAt: 100,
  playbackSequence: 0,
};
const snapshot = {
  protocolVersion: 6,
  roomCode: code,
  revision: 0,
  createdAt: 1,
  updatedAt: 2,
  expiresAt: 3,
  status: 'open',
  mode: 'both',
  joinsOpen: true,
  roundEntryPolicy: 'next',
  participants: [],
  scheduledRound: round,
};

function setup(t) {
  const oldWindow = globalThis.window;
  const oldWebSocket = globalThis.WebSocket;
  const storage = new Map();
  const timers = new Map();
  let timerId = 0;
  globalThis.window = {
    location: { protocol: 'https:', host: 'example.test' },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    setTimeout: (fn, delay) => {
      const id = ++timerId;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, delay) => {
      const id = ++timerId;
      timers.set(id, { fn, delay });
      return id;
    },
    clearInterval: (id) => timers.delete(id),
  };
  class Socket extends EventTarget {
    static OPEN = 1;
    static instances = [];
    readyState = 0;
    sent = [];
    constructor(url) {
      super();
      this.url = url;
      Socket.instances.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }
    receive(data) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
    close(code = 1000) {
      this.readyState = 3;
      const event = new Event('close');
      Object.defineProperty(event, 'code', { value: code });
      this.dispatchEvent(event);
    }
  }
  globalThis.WebSocket = Socket;
  t.after(() => {
    globalThis.window = oldWindow;
    globalThis.WebSocket = oldWebSocket;
  });
  return { Socket, storage, timers };
}

test('guest handshake waits for joined, rejects foreign snapshots, and ignores stale snapshots', async (t) => {
  const { Socket, storage } = setup(t);
  const client = SharedRoomClient.forGuest(code);
  const events = [];
  client.addEventListener('room', (event) => events.push(event.detail));
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'snapshot', snapshot: { ...snapshot, roomCode: 'ZZZZZZZZZZ' } });
  assert.equal(client.currentSnapshot, null);
  socket.receive({ type: 'snapshot', snapshot });
  assert.equal(client.status, 'connecting');
  socket.receive({ type: 'joined', participantId: 'p', resumeToken: 'token', snapshot: { ...snapshot, revision: 1 } });
  await connecting;
  assert.equal(client.currentParticipantId, 'p');
  assert.ok(storage.has(`mbr_shared_room_guest:${code}`));
  socket.receive({ type: 'snapshot', snapshot });
  assert.equal(client.currentSnapshot.revision, 1);
  assert.equal(events.filter((e) => e.type === 'joined').length, 1);
  client.disconnect();
});

test('late round messages cannot regress playback or revive a terminal round', async (t) => {
  const { Socket } = setup(t);
  const client = SharedRoomClient.forGuest(code);
  const events = [];
  client.addEventListener('room', (event) => events.push(event.detail));
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'joined', participantId: 'p', resumeToken: 'token', snapshot });
  await connecting;
  socket.receive({
    type: 'round.playback-control',
    roundId: 'r',
    controlSequence: 2,
    effectiveAt: 200,
    playback: { speed: 2, fastForward: false },
  });
  socket.receive({ type: 'round.started', round: { ...round, status: 'running' } });
  assert.equal(client.currentSnapshot.scheduledRound.playbackSequence, 2);
  assert.equal(client.currentSnapshot.scheduledRound.playback.speed, 2);
  socket.receive({ type: 'round.scheduled', requestId: 'old', round });
  assert.equal(client.currentSnapshot.scheduledRound.status, 'running');
  socket.receive({ type: 'round.playback-control', roundId: 'r', controlSequence: 1, effectiveAt: 150, playback });
  assert.equal(events.filter((e) => e.type === 'playback-control').length, 1);
  client.disconnect();
});

test('invalid roster deltas force resync and superseded socket events cannot change state', async (t) => {
  const { Socket } = setup(t);
  const client = SharedRoomClient.forGuest(code);
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'joined', participantId: 'p', resumeToken: 'token', snapshot });
  await connecting;
  socket.receive({
    type: 'roster.update',
    roomCode: code,
    revision: 1,
    updatedAt: 3,
    expiresAt: 4,
    people: 2,
    marbles: 2,
    members: [{ participantId: 'q', displayName: 'Q', joinedAt: 1, order: 0 }],
  });
  assert.equal(socket.readyState, 3);
  assert.equal(client.status, 'reconnecting');
  socket.receive({ type: 'snapshot', snapshot: { ...snapshot, revision: 99 } });
  assert.equal(client.currentSnapshot.revision, 0);
  client.disconnect();
});

test('host roster updates coalesce snapshots without replaying joins on a full snapshot', async (t) => {
  const { Socket, storage, timers } = setup(t);
  storage.set('mbr_shared_room_host_code', code);
  storage.set(`mbr_shared_room_host:${code}`, 'secret');
  const client = SharedRoomClient.restoreHost();
  const events = [];
  client.addEventListener('room', (event) => events.push(event.detail));
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'snapshot', snapshot });
  await connecting;
  const member = { participantId: 'q', displayName: 'Q', joinedAt: 1, order: 0 };
  const delta = {
    type: 'roster.update',
    roomCode: code,
    revision: 1,
    updatedAt: 3,
    expiresAt: 4,
    people: 1,
    marbles: 1,
    members: [member],
  };
  socket.receive(delta);
  socket.receive(delta);
  assert.equal(events.filter((e) => e.type === 'qr.join').length, 1);
  assert.equal(client.currentSnapshot.revision, 1);
  const rosterTimers = [...timers.values()].filter((timer) => timer.delay === 60);
  assert.equal(rosterTimers.length, 1);
  rosterTimers[0].fn();
  assert.equal(events.filter((e) => e.type === 'snapshot').length, 2);
  socket.receive({ type: 'snapshot', snapshot: { ...snapshot, revision: 2, participants: [member] } });
  assert.equal(events.filter((e) => e.type === 'qr.join').length, 1);
  client.disconnect();
});

test('host schedule acknowledgement and errors settle only the matching requests', async (t) => {
  const { Socket, storage } = setup(t);
  storage.set('mbr_shared_room_host_code', code);
  storage.set(`mbr_shared_room_host:${code}`, 'secret');
  const client = SharedRoomClient.restoreHost();
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'snapshot', snapshot });
  await connecting;
  const first = client.scheduleRound(replay, playback);
  const second = client.scheduleRound(replay, playback);
  await Promise.resolve();
  const requests = socket.sent.filter((m) => m.type === 'host.schedule');
  assert.equal(requests.length, 2);
  socket.receive({ type: 'error', code: 'rejected', message: 'No', requestId: requests[0].requestId });
  await assert.rejects(first, /No/);
  socket.receive({ type: 'round.scheduled', requestId: requests[1].requestId, round: { ...round, sequence: 2 } });
  assert.equal((await second).sequence, 2);
  client.disconnect();
});

test('clock sampling prefers the lowest latency and replaces old samples', () => {
  const { createRoomClientState, recordClockSample } = loadTypeScriptModule('src/room/client/state.ts');
  const state = createRoomClientState();
  recordClockSample(state, 100, 130, 120);
  assert.equal(state.serverClockOffsetMs, 20);
  recordClockSample(state, 100, 200, 150);
  assert.equal(state.serverClockOffsetMs, 20);
  recordClockSample(state, 100, 140, 120);
  assert.equal(state.serverClockOffsetMs, 30);
  for (let i = 0; i < 5; i++) recordClockSample(state, 100, 150 + i, 130);
  assert.equal(state.offsetSamples.length, 5);
  assert.equal(state.serverClockOffsetMs, 39);
});

test('a superseded host disconnect cannot erase a newer room or rotated token', (t) => {
  const { storage } = setup(t);
  storage.set('mbr_shared_room_host_code', code);
  storage.set(`mbr_shared_room_host:${code}`, 'old');
  const first = SharedRoomClient.restoreHost();
  const next = 'ZZZZZZZZZZ';
  storage.set('mbr_shared_room_host_code', next);
  storage.set(`mbr_shared_room_host:${next}`, 'current');
  first.disconnect();
  assert.equal(SharedRoomClient.restoreHost()?.roomCode, next);
  const second = SharedRoomClient.restoreHost();
  storage.set(`mbr_shared_room_host:${next}`, 'rotated');
  second.disconnect();
  assert.equal(storage.get(`mbr_shared_room_host:${next}`), 'rotated');
});

test('a connection listener can immediately disconnect without leaving a socket or timer behind', async (t) => {
  const { Socket, timers } = setup(t);
  const client = SharedRoomClient.forGuest(code);
  client.addEventListener('room', ({ detail }) => {
    if (detail.type === 'connection' && detail.status === 'connecting') client.disconnect();
  });
  const connecting = client.connect();
  assert.ok(Socket.instances.every((socket) => socket.readyState === 3));
  await assert.rejects(connecting, /disconnected/);
  assert.equal(timers.size, 0);
});

test('the same sequence cannot become another round, and playback cannot revive a finished one', async (t) => {
  const { Socket } = setup(t);
  const client = SharedRoomClient.forGuest(code);
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({
    type: 'joined',
    participantId: 'p',
    resumeToken: 'token',
    snapshot: { ...snapshot, scheduledRound: { ...round, status: 'finished' } },
  });
  await connecting;
  socket.receive({ type: 'round.playback-control', roundId: 'r', controlSequence: 7, effectiveAt: 120, playback });
  socket.receive({ type: 'round.started', round: { ...round, roundId: 'other', status: 'running' } });
  assert.equal(client.currentSnapshot.scheduledRound.roundId, 'r');
  assert.equal(client.currentSnapshot.scheduledRound.playbackSequence, 0);
  assert.equal(client.currentSnapshot.scheduledRound.status, 'finished');
  client.disconnect();
});

test('a joined message from another room cannot authorize or persist a guest session', async (t) => {
  const { Socket, storage } = setup(t);
  const client = SharedRoomClient.forGuest(code);
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'snapshot', snapshot });
  socket.receive({
    type: 'joined',
    participantId: 'wrong',
    resumeToken: 'foreign',
    snapshot: { ...snapshot, roomCode: 'ZZZZZZZZZZ' },
  });
  assert.equal(client.currentParticipantId, null);
  assert.equal(client.status, 'connecting');
  assert.equal(storage.has(`mbr_shared_room_guest:${code}`), false);
  socket.receive({ type: 'joined', participantId: 'p', resumeToken: 'token', snapshot });
  await connecting;
  assert.equal(client.currentParticipantId, 'p');
  client.disconnect();
});

test('full snapshots merge newer playback and retain a monotone round identity across a cancellation', async (t) => {
  const { Socket } = setup(t);
  const client = SharedRoomClient.forGuest(code);
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'joined', participantId: 'p', resumeToken: 'token', snapshot });
  await connecting;
  socket.receive({ type: 'round.started', round: { ...round, status: 'running' } });
  socket.receive({
    type: 'round.playback-control',
    roundId: round.roundId,
    controlSequence: 3,
    effectiveAt: 200,
    playback: { speed: 5, fastForward: true },
  });
  socket.receive({
    type: 'snapshot',
    snapshot: { ...snapshot, revision: 2, scheduledRound: { ...round, status: 'running' } },
  });
  assert.equal(client.currentSnapshot.scheduledRound.playback.speed, 5);
  assert.equal(client.currentSnapshot.scheduledRound.playbackSequence, 3);
  socket.receive({ type: 'snapshot', snapshot: { ...snapshot, revision: 2 } });
  assert.equal(client.currentSnapshot.scheduledRound.status, 'running');
  const cancelled = { ...snapshot, revision: 3, scheduledRound: { ...round, status: 'cancelled' } };
  socket.receive({ type: 'snapshot', snapshot: cancelled });
  socket.receive({ type: 'snapshot', snapshot: { ...cancelled, scheduledRound: { ...round, status: 'finished' } } });
  assert.equal(client.currentSnapshot.scheduledRound.status, 'cancelled');
  const preparing = { ...snapshot, revision: 4, preparation: { id: 'next' }, scheduledRound: undefined };
  socket.receive({ type: 'snapshot', snapshot: preparing });
  assert.equal(client.currentSnapshot.scheduledRound, undefined);
  socket.receive({ type: 'round.started', round: { ...round, status: 'running' } });
  assert.equal(client.currentSnapshot.scheduledRound, undefined);
  const next = { ...round, sequence: 2, roundId: 'r2' };
  socket.receive({ type: 'round.scheduled', requestId: 'new', round: next });
  assert.equal(client.currentSnapshot.scheduledRound.roundId, 'r2');
  client.disconnect();
});

test('closing the game view clears timers and sockets but keeps the host session for reload', async (t) => {
  const { Socket, storage, timers } = setup(t);
  storage.set('mbr_shared_room_host_code', code);
  storage.set(`mbr_shared_room_host:${code}`, 'secret');
  const client = SharedRoomClient.restoreHost();
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  socket.receive({ type: 'snapshot', snapshot });
  await connecting;
  client.dispose();
  assert.equal(socket.readyState, 3);
  assert.equal(timers.size, 0);
  const restored = SharedRoomClient.restoreHost();
  assert.equal(restored.roomCode, code);
  restored.disconnect();
  assert.equal(SharedRoomClient.restoreHost(), null);
});

test('a late snapshot cannot authenticate a new socket or release a pending result', async (t) => {
  const { Socket, storage } = setup(t);
  storage.set('mbr_shared_room_host_code', code);
  storage.set(`mbr_shared_room_host:${code}`, 'secret');
  const client = SharedRoomClient.restoreHost();
  const connecting = client.connect();
  const socket = Socket.instances[0];
  socket.open();
  const current = { ...snapshot, revision: 4, scheduledRound: { ...round, status: 'running' } };
  socket.receive({ type: 'snapshot', snapshot: current });
  await connecting;
  socket.close(1006);
  client.reportResult('r', ['A']);
  const restoring = client.connect();
  const next = Socket.instances.at(-1);
  next.open();
  next.receive({ type: 'snapshot', snapshot: { ...current, revision: 2 } });
  assert.notEqual(client.status, 'connected');
  assert.equal(next.sent.filter((m) => m.type === 'host.result').length, 0);
  next.receive({ type: 'snapshot', snapshot: { ...current, revision: 5 } });
  await restoring;
  assert.equal(next.sent.filter((m) => m.type === 'host.result').length, 1);
  client.disconnect();
});
