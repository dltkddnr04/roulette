const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { nonce } = loadTypeScriptModule('src/broadcast/server/authorization.ts');
const { BroadcastVault } = loadTypeScriptModule('src/broadcast/server/vault.ts', {
  'cloudflare:workers': {
    DurableObject: class {
      constructor(ctx, env) {
        this.ctx = ctx;
        this.env = env;
      }
    },
  },
});

function saved(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const records = new Map();
  const storage = {
    get: async (key) => structuredClone(records.get(key)),
    put: async (key, entry) => records.set(key, structuredClone(entry)),
    deleteAll: async () => records.clear(),
    setAlarm: async (deadline) => {
      storage.alarm = deadline;
    },
    deleteAlarm: async () => {
      storage.alarm = null;
    },
  };
  const open = () => new BroadcastVault({ storage }, { TWITCH_CLIENT_ID: 'example' });
  return {
    storage,
    records,
    open,
    until: (timestamp) => {
      now = timestamp;
    },
  };
}

test('an encrypted alert URL survives eviction and expires at the original 30-day deadline', async (t) => {
  const fixture = saved(t);
  const key = nonce();
  const url = 'https://toon.at/widget/alertbox/private-key';
  const expires = Date.now() + 30 * 86400000;
  await fixture.open().remember(key, 'toonation', url);
  assert.equal(fixture.storage.alarm, expires);
  const stored = fixture.records.get('grant');
  assert.deepEqual(Object.keys(stored).sort(), ['ciphertext', 'expires', 'iv']);
  assert.equal(Buffer.from(stored.ciphertext).includes(url), false);
  assert.equal(Buffer.from(stored.ciphertext).includes(key), false);
  const next = fixture.open();
  assert.equal((await next.redeem(nonce(), 'toonation')).ok, false);
  assert.equal((await next.redeem(key, 'twitch')).ok, false);
  fixture.until(expires - 1);
  await next.alarm();
  assert.equal(fixture.storage.alarm, expires);
  assert.equal((await next.redeem(key, 'toonation')).grant.accessToken, url);
  fixture.until(expires);
  assert.equal(await next.present(), false);
  assert.deepEqual(await next.redeem(key, 'toonation'), { ok: false, error: 'auth' });
  assert.equal(fixture.records.size, 0);
  assert.equal(fixture.storage.alarm, null);
  await next.alarm();
  assert.equal(fixture.records.size, 0);
});

test('renewals serialize across tabs and do not extend retention or undo a disconnect', async (t) => {
  const fixture = saved(t);
  const vault = fixture.open();
  const key = nonce();
  let index = 0;
  const expires = Date.now() + 30 * 86400000;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const number = index++;
    assert.equal(init.body.get('refresh_token'), `refresh-${number}`);
    await new Promise((resolve) => setImmediate(resolve));
    return Response.json({
      refresh_token: `refresh-${number + 1}`,
      access_token: `access-${number}`,
      expires_in: 3600,
    });
  });
  await vault.remember(key, 'twitch', 'refresh-0');
  fixture.until(expires - 1000);
  const results = await Promise.all([vault.redeem(key, 'twitch'), vault.redeem(key, 'twitch')]);
  assert.deepEqual(
    results.map((result) => result.grant.accessToken),
    ['access-0', 'access-1']
  );
  assert.equal(fixture.storage.alarm, expires);
  const restored = fixture.open();
  await Promise.all([restored.redeem(key, 'twitch'), restored.forget()]);
  assert.equal(fixture.records.size, 0);
  assert.equal(fixture.storage.alarm, null);
  assert.equal((await restored.redeem(key, 'twitch')).ok, false);
  assert.equal(index, 3);
});

test('alarms clear dormant grants and transient failures preserve grants until revocation', async (t) => {
  const fixture = saved(t);
  const key = nonce();
  const vault = fixture.open();
  await vault.remember(key, 'twitch', 'refresh-value');
  let status = 503;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
  assert.deepEqual(await vault.redeem(key, 'twitch'), { ok: false, error: 'network' });
  assert.equal(await vault.present(), true);
  status = 401;
  assert.deepEqual(await vault.redeem(key, 'twitch'), { ok: false, error: 'auth' });
  assert.equal(await vault.present(), false);
  await vault.remember(key, 'twitch', 'refresh-value');
  fixture.until(fixture.storage.alarm);
  await fixture.open().alarm();
  assert.equal(fixture.records.size, 0);
  assert.equal(fixture.storage.alarm, null);
});
