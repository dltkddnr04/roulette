const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { RoomStreams } = loadTypeScriptModule('src/broadcast/server/room.ts');

test('stopping a later restore does not allow an earlier cancelled restore to start', async (t) => {
  const streams = new RoomStreams('b'.repeat(32), { BROADCAST_VAULT: {} }, { roomCode: 'ABCDEFGHJK' }, () => {});
  t.after(() => streams.dispose());
  const first = 'a'.repeat(32);
  const second = 'b'.repeat(32);
  streams.control({ action: 'stop', source: 'toonation', id: first });
  streams.control({ action: 'stop', source: 'toonation', id: second });
  const response = await streams.request('toonation', 'restore', 'https://roulette.example', {
    id: first,
    proof: 'a'.repeat(43),
    settings: { chat: false, donation: true, multiply: false, step: 1000, cap: 100, commands: '' },
  });
  assert.equal(response.status, 409);
  assert.deepEqual(streams.activeIds(), []);
});
