// Replay generated provider batches into both versions, checking account
// ownership, visible order, persistent caps, receipts and notification order.
const path = require('node:path');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('../test/load-typescript.cjs');
const index = process.argv.indexOf('--root');
if (index < 0 || !process.argv[index + 1])
  throw new Error('Usage: node scripts/compare-enrollment.cjs --root /path/to/baseline');
const modules = [process.argv[index + 1], path.resolve(__dirname, '..')].map((root) =>
  load(path.resolve(root, 'src/broadcast/server/enrollment.ts'))
);
let seed = 334510;
const rand = (limit) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 4294967296) * limit);
};
const names = [
  'Guest',
  'guest',
  'GUEST',
  'Guest (CHZZK)',
  '🎲'.repeat(64),
  'x'.repeat(128),
  '익명',
  'Guest (Twitch 2)',
  'i',
  'İ',
];
const sources = ['twitch', 'chzzk', 'toonation', 'soop'];
const batches = 400;
let entries = 0;
let current = {
  participants: [{ participantId: 'qr', displayName: 'Guest', joinedAt: 0, order: 0, resumeTokenHash: 'qr' }],
  nextParticipantOrder: 1,
  donationIds: [],
  chatIds: [],
};
for (let i = 0; i < batches; i++) {
  const burst = Array.from({ length: 1 + rand(64) }, () => {
    const source = sources[rand(sources.length)];
    const kind = source === 'toonation' || rand(2) === 0 ? 'donation' : 'chat';
    const cap = kind === 'chat' ? 1 : rand(10) + 1;
    return {
      source,
      identity: String(rand(128)),
      eventId: String(rand(4000)),
      displayName: names[rand(names.length)],
      kind,
      count: kind === 'chat' ? 1 : rand(cap + 1),
      cap,
    };
  });
  const [original, candidate] = modules.map(({ admitEntries }) => {
    const state = structuredClone(current);
    const awards = [];
    const receipt = admitEntries(
      state,
      burst,
      i,
      () => String(state.nextParticipantOrder),
      (...args) => awards.push(args)
    );
    return { state, awards, receipt };
  });
  assert.deepEqual(candidate, original, `batch ${i}`);
  entries += burst.length;
  current = candidate.state;
  if (i % 23 === 22) current.participants.length = 1;
  else if (current.participants.length > 1) {
    const at = 1 + rand(current.participants.length - 1);
    const p = current.participants[at];
    if (rand(2)) current.participants.splice(at, 1);
    else {
      p.donationCredit ??= p.marbles - Number(p.chatJoined);
      p.marbles = 1;
    }
  }
}
console.log(JSON.stringify({ batches, entries }));
