// Validate both directions against a checkout with the same wire version.
const path = require('node:path');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('../test/load-typescript.cjs');
const index = process.argv.indexOf('--root');
if (index < 0 || !process.argv[index + 1])
  throw new Error('Usage: node scripts/compare-protocol.cjs --root /path/to/baseline');
const old = load(path.resolve(process.argv[index + 1], 'src/sharedRoomProtocol.ts'));
const next = load(path.resolve(__dirname, '../src/sharedRoomProtocol.ts'));
assert.equal(next.SHARED_ROOM_PROTOCOL_VERSION, old.SHARED_ROOM_PROTOCOL_VERSION);
const playback = { speed: 1, fastForward: false };
const replay = {
  version: 1,
  seed: 's',
  mapIndex: 0,
  participants: ['A*2'],
  winnerRange: { start: 0, end: 0 },
  skillsEnabled: true,
};
const round = {
  roundId: 'r',
  sequence: 1,
  replay,
  startAt: 10,
  status: 'scheduled',
  playback,
  playbackEffectiveAt: 10,
  playbackSequence: 0,
};
const snapshot = {
  protocolVersion: 6,
  roomCode: 'ABCDEFGHJK',
  revision: 0,
  createdAt: 1,
  updatedAt: 2,
  expiresAt: 3,
  status: 'open',
  mode: 'both',
  joinsOpen: true,
  participants: [
    { participantId: 'p', displayName: '  Ａlice ', order: 0, joinedAt: 1 },
    { participantId: 'stream', source: 'chzzk', marbles: 2, order: 1, joinedAt: 2, displayName: 'Bob' },
  ],
  scheduledRound: round,
  roundEntryPolicy: 'next',
};
const client = [
  { type: 'hello', protocolVersion: 6, role: 'guest', displayName: 'Alice' },
  { type: 'avatar.sync' },
  { type: 'host.prepare', requestId: 'r' },
  { type: 'host.release', requestId: 'r' },
  { type: 'host.roster', action: 'clear-all', expectedRevision: 0 },
  { type: 'host.broadcast', source: 'twitch', id: 'a'.repeat(32), action: 'stop' },
  { type: 'ping', id: 'p', clientSentAt: 3 },
  { type: 'host.schedule', requestId: 'r', replay, playback },
  { type: 'host.playback-control', roundId: 'r', playback: { speed: 2 } },
  { type: 'host.result', roundId: 'r', winners: ['A'] },
  { type: 'host.cancel', roundId: 'r' },
  { type: 'host.close' },
  { type: 'guest.sync-request', requestId: 'r', roundId: 'r' },
  {
    type: 'host.sync-response',
    requestId: 'r',
    roundId: 'r',
    physicsTick: 2,
    sampledAt: 3,
    playback,
    playbackSequence: 0,
  },
  { type: 'leave' },
];
const server = [
  { type: 'broadcast.status', source: 'twitch', id: 'a'.repeat(32), status: 'live' },
  { type: 'broadcast.warning', limited: 1, failed: false },
  { type: 'broadcast.activity', items: [{ kind: 'join', source: 'twitch', displayName: 'A' }] },
  { type: 'room.avatars', images: [] },
  {
    type: 'roster.update',
    roomCode: 'ABCDEFGHJK',
    revision: 1,
    updatedAt: 3,
    expiresAt: 4,
    people: 1,
    marbles: 1,
    members: [{ participantId: 'p', displayName: 'A', joinedAt: 1, order: 0 }],
  },
  { type: 'snapshot', snapshot },
  { type: 'joined', participantId: 'p', resumeToken: 't', snapshot },
  { type: 'round.scheduled', requestId: 'r', round },
  { type: 'round.started', round: { ...round, status: 'running' } },
  { type: 'round.sync-request', requestId: 'r', roundId: 'r', participantId: 'p' },
  {
    type: 'round.catchup',
    requestId: 'r',
    round: { ...round, status: 'running' },
    physicsTick: 2,
    sampledAt: 3,
    playback,
    playbackSequence: 0,
  },
  { type: 'round.catchup-failed', requestId: 'r', roundId: 'r', reason: 'timeout' },
  { type: 'round.playback-control', roundId: 'r', controlSequence: 1, effectiveAt: 2, playback },
  { type: 'round.result', result: { roundId: 'r', winners: ['A'], reportedAt: 3 }, snapshot },
  { type: 'round.cancelled', roundId: 'r', reason: 'why', snapshot },
  { type: 'room.closed', reason: 'why', snapshot },
  { type: 'pong', id: 'p', clientSentAt: 1, serverTime: 2 },
  { type: 'error', code: 'bad', message: 'oops' },
  { type: 'connection', status: 'open' },
];

const replacements = [
  undefined,
  null,
  NaN,
  Infinity,
  0,
  -1,
  Number.MAX_SAFE_INTEGER + 1,
  '',
  false,
  true,
  [],
  {},
  'future',
  'A\u0000B',
  'constructor',
  '__proto__',
];

function* variants(value) {
  for (const [key, original] of Object.entries(value)) {
    const replace = (replacement) => {
      const variant = Array.isArray(value) ? value.slice() : { ...value };
      variant[key] = replacement;
      return variant;
    };
    for (const replacement of replacements) yield replace(replacement);
    if (original && typeof original === 'object') {
      for (const nested of variants(original)) yield replace(nested);
    }
  }
}

let comparisons = 0;
let accepted = 0;
for (const [method, examples] of [
  ['parseRoomClientMessage', client],
  ['parseRoomServerMessage', server],
]) {
  for (const example of examples) {
    const compare = (message) => {
      const actual = next[method](message);
      const expected = old[method](message);
      assert.deepEqual(actual, expected, `${method} ${example.type} #${comparisons}`);
      if (actual) accepted++;
      comparisons++;
    };
    compare(example);
    for (const variant of variants(example)) compare(variant);
  }
}
console.log(JSON.stringify({ comparisons, accepted, rejected: comparisons - accepted }));
