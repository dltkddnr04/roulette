const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { encodeSoopPacket, decodeSoopPacket, soopLogin, soopJoin, soopKeepAlive, soopEvent } = loadTypeScriptModule(
  'src/broadcast/server/soopProtocol.ts'
);

// Build a wire frame independently of the encoder.
function wire(code, fields, ret = '00') {
  const body = Buffer.from(fields.length ? `\f${fields.join('\f')}\f` : '\f', 'utf8');
  return Buffer.concat([
    Buffer.from(`\x1b\t${String(code).padStart(4, '0')}${String(body.length).padStart(6, '0')}${ret}`, 'ascii'),
    body,
  ]);
}
const packet = (code, fields, ret) => decodeSoopPacket(wire(code, fields, ret));
const event = (code, fields, video = false, ad = false) => soopEvent(packet(code, fields), 'bj', video, ad);

test('SDK login, join and keepalive use byte lengths and exact separators', () => {
  assert.deepEqual(Buffer.from(soopLogin('access')), wire(16, ['access', '16']));
  const log =
    'log\x11\x06&\x06is_chat_sdk\x06=\x06true\x06&\x06sdk_client_id\x06=\x06client\x06&\x06sdk_client_secret\x06=\x06secret\x12access_system\x11html5\x12';
  assert.deepEqual(
    Buffer.from(soopJoin('123', 'ticket', 'client', 'secret')),
    wire(2, ['123', 'ticket', '5', '', log])
  );
  assert.deepEqual(Buffer.from(soopKeepAlive()), wire(0, []));
  const frame = wire(5, ['안녕하세요', 'viewer', '', '', '', '시청자']);
  assert.deepEqual(decodeSoopPacket(frame), {
    code: 5,
    retCode: 0,
    fields: ['안녕하세요', 'viewer', '', '', '', '시청자'],
  });
  assert.deepEqual(Buffer.from(encodeSoopPacket(5, ['안녕하세요'])), wire(5, ['안녕하세요']));
  assert.throws(() => soopLogin('bad\fvalue'));
  assert.throws(() => soopJoin('123', 'ticket', 'client', 'bad\x11secret'));
});

test('malformed frames, oversized fields, bad UTF-8 and rejected responses fail closed', () => {
  const valid = wire(18, ['bj', 'viewer', 'Name', '10']);
  for (const frame of [null, 'text', valid.subarray(1), valid.subarray(0, -1), Buffer.alloc(65537)])
    assert.equal(decodeSoopPacket(frame), null);
  const invalidHeader = Buffer.from(valid);
  invalidHeader[3] = 0x78;
  assert.equal(decodeSoopPacket(invalidHeader), null);
  const invalidUtf8 = Buffer.from(valid);
  invalidUtf8[15] = 0xff;
  assert.equal(decodeSoopPacket(invalidUtf8), null);
  assert.equal(soopEvent(packet(18, ['bj', 'viewer', 'Name', '10'], '-1'), 'bj', true, true), null);
  assert.throws(() => encodeSoopPacket(5, ['x'.repeat(65536)]));
  assert.throws(() => encodeSoopPacket(10000));
});

test('only identified chat and local live balloon gifts are accepted', () => {
  const chat = ['!join\r', 'viewer', '', '', '', 'Name', '0', '0'];
  assert.equal(event(5, chat).text, '!join');
  assert.equal(event(5, ['', ...chat.slice(1)]), null);
  assert.equal(event(5, ['!join', '', ...chat.slice(2)]), null);
  assert.equal(event(5, ['!join', 'anonymous', ...chat.slice(2)]), null);
  const gift = ['bj', 'viewer', 'Name', '20', '42'];
  const first = event(18, gift);
  assert.equal(first.type, 'donation');
  assert.equal(first.amount, 20);
  assert.equal(first.eventId, event(18, gift).eventId);
  assert.notEqual(first.eventId, event(18, [...gift.slice(0, 4), '43']).eventId);
  for (const fields of [
    ['other', ...gift.slice(1)],
    ['bj', '', 'Name', '20'],
    ['bj', 'viewer', 'Name', '-1'],
    ['bj', 'viewer', 'Name', '1.5'],
    ['bj', 'viewer', 'Name', '1000000001'],
  ])
    assert.equal(event(18, fields), null);
  // Relay, VOD, subscriptions, station ads, and unrelated services never grant.
  for (const code of [33, 86, 103, 107, 108, 20]) assert.equal(event(code, gift, true, true), null);
});

test('video and ad gifts require opt-in and exclude relayed broadcasts', () => {
  const video = ['', 'bj', 'viewer', 'Name', '30', '7', '', '0', '0'];
  assert.equal(event(105, video), null);
  assert.equal(event(105, video, true).amount, 30);
  video[8] = '1';
  assert.equal(event(105, video, true), null);
  const ad = ['', 'bj', 'viewer', 'Name', '', '', 'title', '', '', '40', '8', '', '0', '0'];
  assert.equal(event(87, ad), null);
  assert.equal(event(87, ad, false, true).amount, 40);
  ad[13] = '1';
  assert.equal(event(87, ad, true, true), null);
});
