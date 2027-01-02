const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { TransientGrants } = loadTypeScriptModule('src/broadcast/server/transient.ts');

const secret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
function storageFixture() {
  let records = new Map();
  let tail = Promise.resolve();
  const operations = (map) => ({
    async get(key) {
      if (Array.isArray(key))
        return new Map(key.filter((id) => map.has(id)).map((id) => [id, structuredClone(map.get(id))]));
      return structuredClone(map.get(key));
    },
    async list({ prefix }) {
      return new Map(
        [...map].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])
      );
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async delete(key) {
      if (Array.isArray(key)) return key.reduce((n, id) => n + Number(map.delete(id)), 0);
      return map.delete(key);
    },
  });
  const storage = {
    async get(key) {
      return operations(records).get(key);
    },
    async list(options) {
      return operations(records).list(options);
    },
    transaction(fn) {
      const result = tail.then(async () => {
        const snapshot = new Map(records);
        const value = await fn(operations(snapshot));
        records = snapshot;
        return value;
      });
      tail = result.then(
        () => {},
        () => {}
      );
      return result;
    },
  };
  return { storage, records: () => records };
}

test('grants are encrypted, bound to their source and secret, and restored after eviction', async () => {
  const { storage, records } = storageFixture();
  const token = secret();
  const grants = new TransientGrants(storage);
  await grants.put(token, 'twitch', 'refresh-private');
  const [key, record] = [...records()][0];
  assert.equal(key.includes(token), false);
  assert.equal(JSON.stringify(record).includes('refresh-private'), false);
  assert.equal(Buffer.from(record.ciphertext).includes('refresh-private'), false);
  assert.equal(await new TransientGrants(storage).get(token, 'twitch'), 'refresh-private');
  await assert.rejects(grants.get(secret(), 'twitch'), /Grant unavailable/);
  await assert.rejects(grants.get(token, 'chzzk'), /Grant unavailable/);
  await assert.rejects(grants.put('short', 'twitch', 'value'), /Grant unavailable/);
  await assert.rejects(grants.put(token, 'twitch', 'bad value'), /Grant unavailable/);
  record.ciphertext = new Uint8Array([1, 2, 3]).buffer;
  await assert.rejects(grants.get(token, 'twitch'), /Grant unavailable/);
});

test('expiry is capped by the room deadline and expired records are removed', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { storage, records } = storageFixture();
  const token = secret();
  const grants = new TransientGrants(storage, now + 1000);
  await grants.put(token, 'chzzk', 'refresh');
  assert.equal([...records().values()][0].expires, now + 1000);
  now += 1000;
  await assert.rejects(grants.get(token, 'chzzk'), /Grant unavailable/);
  assert.equal(records().size, 0);
  await assert.rejects(grants.put(token, 'chzzk', 'refresh'), /Grant unavailable/);
  const normal = new TransientGrants(storage);
  await normal.put(token, 'chzzk', 'refresh');
  now += 12 * 60 * 60 * 1000;
  await normal.purgeExpired();
  assert.equal(records().size, 0);
});

test('each source has a bounded number of grants and delete preserves other secrets', async () => {
  const { storage, records } = storageFixture();
  const grants = new TransientGrants(storage);
  const tokens = Array.from({ length: 65 }, secret);
  for (const token of tokens) await grants.put(token, 'twitch', 'refresh');
  await grants.put(tokens[64], 'chzzk', 'other');
  assert.equal([...records().keys()].filter((key) => key.includes(':twitch:')).length, 64);
  await grants.delete(tokens[64]);
  await assert.rejects(grants.get(tokens[64], 'twitch'), /Grant unavailable/);
  await assert.rejects(grants.get(tokens[64], 'chzzk'), /Grant unavailable/);
  assert.equal(records().size, 63);
  await grants.clear();
  assert.equal(records().size, 0);
});

test('a stale delete cannot remove a newer revision', async () => {
  const { storage, records } = storageFixture();
  const first = new TransientGrants(storage);
  const second = new TransientGrants(storage);
  const token = secret();
  await first.put(token, 'twitch', 'old');
  const get = storage.get.bind(storage);
  let release;
  let captured;
  const snapshot = new Promise((resolve) => {
    captured = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  storage.get = async (key) => {
    const result = await get(key);
    if (Array.isArray(key)) {
      captured();
      await gate;
    }
    return result;
  };
  const deleting = first.delete(token);
  await snapshot;
  await second.put(token, 'twitch', 'new');
  release();
  await deleting;
  assert.equal(records().size, 1);
  assert.equal(await second.get(token, 'twitch'), 'new');
});
