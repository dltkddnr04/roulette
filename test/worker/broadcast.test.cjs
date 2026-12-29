const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { parseConfigFileTextToJson } = require('typescript');

// Use the exact workerd and bundler versions locked with the deployment CLI.
const wrangler = createRequire(require.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare');
const { buildSync } = wrangler('esbuild');

// A second local Worker owns *all* outgoing fetches, including the Upgrade.
// No OAuth app keys, Cloudflare account or external network are used.
async function mockProvider(request) {
  const url = new URL(request.url);
  if (url.href === 'https://toon.at/widget/alertbox/sampleKey' && request.method === 'GET')
    return new Response('<html>{"payload":"opaque"}</html>');
  if (url.href === 'https://ws.toon.at/opaque' && request.headers.get('Upgrade') === 'websocket') {
    const [client, provider] = Object.values(new WebSocketPair());
    provider.accept();
    provider.addEventListener('message', (e) => {
      if (e.data !== '#pong') return;
      provider.send(
        JSON.stringify({
          code: 101,
          content: {
            amount: 3500,
            name: '해변',
            account: 'fixture',
            message: 'sample-private-text',
            donation_id: 12345,
          },
        })
      );
      provider.send('#block');
    });
    provider.send('#ping');
    return new Response(null, { status: 101, webSocket: client });
  }
  if (url.href === 'https://openapi.chzzk.naver.com/auth/v1/token') {
    const form = await request.json();
    if (form.clientSecret === 'example' && form.grantType === 'authorization_code' && form.code === 'example')
      return Response.json({ code: 200, content: { accessToken: 'access', refreshToken: 'refresh', expiresIn: 3600 } });
  }
  if (url.href === 'https://id.twitch.tv/oauth2/token' || url.href === 'https://openapi.sooplive.com/auth/token') {
    const form = await request.formData();
    if (form.get('code') === 'example' && form.get('grant_type') === 'authorization_code')
      return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
  }
  if (url.hostname === 'openapi.chzzk.naver.com' && request.headers.get('authorization') === 'Bearer access') {
    if (url.pathname === '/open/v1/sessions/auth')
      return Response.json({ code: 200, content: { url: 'https://ssio08.nchat.naver.com?auth=example' } });
    if (
      url.pathname === '/open/v1/sessions/events/subscribe/chat' &&
      url.searchParams.get('sessionKey') === 'example+key'
    )
      return new Response(null, { status: 204 });
  }
  return new Response(null, { status: 400 });
}

test(
  'workerd authenticates the real room host, exchanges grants and streams an upgraded alert box',
  { timeout: 20000 },
  async (t) => {
    const path = 'wrangler.jsonc';
    const { config } = parseConfigFileTextToJson(path, readFileSync(path, 'utf8'));
    const script = buildSync({ entryPoints: [config.main], format: 'esm', bundle: true, write: false }).outputFiles[0]
      .text;
    const options = {
      modules: true,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
    };
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        host: '127.0.0.1',
        workers: [
          {
            ...options,
            name: 'rooms',
            script,
            outboundService: 'mock',
            durableObjects: { ROOMS: { className: 'RoomDurableObject', useSQLite: true } },
            bindings: {
              TWITCH_CLIENT_ID: 'example',
              CHZZK_CLIENT_ID: 'example',
              CHZZK_CLIENT_SECRET: 'example',
              SOOP_CLIENT_ID: 'example',
              SOOP_CLIENT_SECRET: 'example',
            },
          },
          { ...options, name: 'mock', script: `export default { fetch: ${mockProvider.toString()} };` },
        ],
      })
    );
    t.after(() => mf.dispose());
    const origin = 'https://roulette.example';
    const create = await mf.dispatchFetch(`${origin}/api/rooms`, { method: 'POST' });
    assert.equal(create.status, 200);
    const { roomCode, hostToken, protocolVersion } = await create.json();
    const room = `${origin}/api/rooms/${roomCode}`;
    const ws = (await mf.dispatchFetch(`${room}/ws`, { headers: { Upgrade: 'websocket' } })).webSocket;
    assert.ok(ws);
    ws.accept();
    const auth = new Promise((resolve) =>
      ws.addEventListener('message', (e) => resolve(JSON.parse(e.data)), { once: true })
    );
    ws.send(JSON.stringify({ type: 'hello', role: 'host', hostToken, protocolVersion }));
    assert.equal((await auth).type, 'snapshot');
    const post = (resource, body, extra) =>
      mf.dispatchFetch(`${room}/broadcast/${resource}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hostToken}`, Origin: origin, ...extra },
        body: JSON.stringify(body),
      });
    for (const platform of ['twitch', 'chzzk', 'soop']) {
      const start = await post(`${platform}/authorize`, { chat: true, donation: true });
      assert.equal(start.status, 200);
      const cookie = start.headers.get('set-cookie').split(';')[0];
      const { state } = await start.json();
      const response = await post(`${platform}/exchange`, { state, code: 'example' }, { cookie });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).accessToken, 'access');
    }
    assert.equal((await post('chzzk/session', { accessToken: 'access' })).status, 200);
    assert.equal(
      (await post('chzzk/subscribe', { accessToken: 'access', event: 'chat', sessionKey: 'example+key' })).status,
      204
    );
    const data = { url: 'https://toon.at/widget/alertbox/sampleKey' };
    assert.equal((await post('toonation/listen', data, { Authorization: 'Bearer wrong' })).status, 403);
    const body = await post('toonation/listen', data);
    assert.equal(body.status, 200);
    const messages = (await body.text())
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    assert.deepEqual(messages, [
      { type: 'ready' },
      { type: 'donation', eventId: 'receipt:12345', userId: 'fixture', displayName: '해변', amount: 3500 },
      { type: 'denied' },
    ]);
    ws.close();
  }
);
