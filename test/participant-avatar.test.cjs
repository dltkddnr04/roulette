const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { isQrAvatar, isWinnerAvatar } = loadTypeScriptModule('src/roomAvatar.ts');
const { parseRoomClientMessage, SHARED_ROOM_PROTOCOL_VERSION } = loadTypeScriptModule('src/sharedRoomProtocol.ts');

// Header-only JPEG fixture for testing the wire validator's size checks.
function jpeg(width, height = width, padding = 0) {
  const bytes = Buffer.from([
    255,
    216,
    255,
    192,
    0,
    11,
    8,
    height >> 8,
    height & 255,
    width >> 8,
    width & 255,
    1,
    1,
    17,
    0,
    255,
    218,
    0,
    8,
    1,
    1,
    0,
    0,
    63,
    0,
  ]);
  return `data:image/jpeg;base64,${Buffer.concat([bytes, Buffer.alloc(padding + 1), Buffer.from([255, 217])]).toString('base64')}`;
}

test('QR and winner photos enforce independent JPEG dimensions and byte limits', () => {
  assert.equal(isQrAvatar(jpeg(96)), true);
  assert.equal(isQrAvatar(jpeg(256)), true);
  assert.equal(isQrAvatar(jpeg(256, 96)), false);
  assert.equal(isQrAvatar(jpeg(512)), false);
  assert.equal(isQrAvatar(jpeg(256, 256, 8192)), false);
  assert.equal(isWinnerAvatar(jpeg(512)), true);
  assert.equal(isWinnerAvatar(jpeg(256)), false);
  assert.equal(isWinnerAvatar(jpeg(512, 511)), false);
  assert.equal(isWinnerAvatar(jpeg(512, 512, 65536)), false);
  assert.equal(isWinnerAvatar(jpeg(512).slice(0, -4)), false);
});

test('winner photo is optional and requires a valid guest photo on initial join', () => {
  const hello = {
    type: 'hello',
    protocolVersion: SHARED_ROOM_PROTOCOL_VERSION,
    role: 'guest',
    displayName: 'Guest',
    avatar: jpeg(256),
    winnerAvatar: jpeg(512),
  };
  assert.deepEqual(parseRoomClientMessage(hello), hello);
  assert.equal(parseRoomClientMessage({ ...hello, avatar: undefined }), null);
  assert.equal(parseRoomClientMessage({ ...hello, winnerAvatar: jpeg(256) }), null);
  assert.equal(parseRoomClientMessage({ ...hello, role: 'host' }), null);
  assert.equal(parseRoomClientMessage({ ...hello, participantId: 'abc', resumeToken: 'abc' }), null);
  const legacy = { ...hello, avatar: jpeg(96), winnerAvatar: undefined };
  assert.ok(parseRoomClientMessage(legacy));
});
