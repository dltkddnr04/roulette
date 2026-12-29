const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { fetch: workerFetch } = loadTypeScriptModule('src/worker.ts');
const origin = 'https://roulette.example';
const code = 'ABCDEFGHJK';
const env = {
  TWITCH_CLIENT_ID: 'twitch-id',
  TWITCH_CLIENT_SECRET: 'twitch-secret',
  CHZZK_CLIENT_ID: 'chzzk-id',
  CHZZK_CLIENT_SECRET: 'chzzk-secret',
  SOOP_CLIENT_ID: 'soop-id',
  SOOP_CLIENT_SECRET: 'soop-secret',
  ROOMS: {
    getByName(name) {
      assert.equal(name, code);
      return {
        fetch: async (request) => {
          assert.equal(new URL(request.url).pathname, '/internal/host');
          return new Response(null, {
            status: request.headers.get('authorization') === 'Bearer host-token' ? 204 : 403,
          });
        },
      };
    },
  },
};

function post(provider, action, body, extra = {}, bindings = env) {
  return workerFetch(
    new Request(`${origin}/api/rooms/${code}/broadcast/${provider}/${action}`, {
      method: 'POST',
      headers: { origin, authorization: 'Bearer host-token', 'content-type': 'application/json', ...extra },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    bindings
  );
}

function mockProvider(t, handler) {
  const previous = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  t.after(() => {
    global.fetch = previous;
  });
  return calls;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function authorize(provider) {
  const response = await post(provider, 'authorize', { chat: true, donation: true });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  const body = await response.json();
  assert.match(cookie, new RegExp(`^mr_oauth_${provider}=`));
  assert.match(cookie, /HttpOnly; SameSite=Lax; Max-Age=300; Secure/);
  assert.match(cookie, new RegExp(`Path=/api/rooms/${code}/broadcast/${provider}/`));
  return { ...body, cookie: cookie.split(';')[0] };
}

test('the app list reveals only ready providers and no secrets, and unregistered routes fail closed', async (t) => {
  const network = mockProvider(t, () => json({}));
  const list = async (bindings) => {
    const response = await workerFetch(new Request(`${origin}/api/broadcast/platforms`), bindings);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  const unconfigured = { ROOMS: env.ROOMS };
  assert.deepEqual(await list(unconfigured), { available: ['toonation'] });
  assert.deepEqual(
    await list({ ...unconfigured, TWITCH_CLIENT_ID: 'public', SOOP_CLIENT_ID: 'id', CHZZK_CLIENT_SECRET: 'secret' }),
    { available: ['twitch', 'toonation'] }
  );
  assert.deepEqual(await list(env), { available: ['twitch', 'chzzk', 'soop', 'toonation'] });
  for (const platform of ['twitch', 'chzzk', 'soop']) {
    const response = await post(platform, 'authorize', { chat: true, donation: false }, {}, unconfigured);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'unconfigured' });
  }
  assert.equal((await post('chzzk', 'session', { accessToken: 'empty' }, {}, unconfigured)).status, 503);
  assert.equal((await post('toonation', 'listen', { url: 'https://example.org/not-allowed' })).status, 400);
  assert.equal(
    (
      await post(
        'toonation',
        'listen',
        { url: 'https://toon.at/widget/alertbox/sample' },
        { authorization: 'Bearer guest' }
      )
    ).status,
    403
  );
  assert.equal(network.length, 0);
});

test('each account link uses the selected permissions, registered redirect convention and platform endpoint', async () => {
  for (const [provider, options, domain, scope] of [
    ['twitch', { chat: true, donation: false }, 'id.twitch.tv', 'user:read:chat'],
    ['twitch', { chat: false, donation: true }, 'id.twitch.tv', 'bits:read'],
    ['soop', { chat: true, donation: true }, 'openapi.sooplive.com', 'broad_access_chatinfo'],
    ['chzzk', { chat: true, donation: true }, 'chzzk.naver.com', null],
  ]) {
    const { url, state } = await (await post(provider, 'authorize', options)).json();
    const target = new URL(url);
    assert.equal(target.protocol, 'https:');
    assert.equal(target.host, domain);
    assert.equal(target.searchParams.get('scope'), scope);
    assert.doesNotMatch(url, /secret|verifier/);
    if (provider === 'soop') {
      assert.equal(target.searchParams.has('state'), false);
    } else {
      assert.equal(target.searchParams.get('state'), state);
      assert.equal(
        target.searchParams.get(provider === 'twitch' ? 'redirect_uri' : 'redirectUri'),
        `${origin}/api/broadcast/${provider}/callback`
      );
    }
  }
});

test('requires same origin, JSON and a valid room host before contacting providers', async (t) => {
  const calls = mockProvider(t, () => {
    throw new Error('Unexpected provider call');
  });
  for (const headers of [
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { authorization: 'Bearer visitor' },
    { authorization: 'Basic abc' },
    { 'content-type': 'text/plain' },
  ]) {
    assert.equal((await post('twitch', 'authorize', { chat: true, donation: false }, headers)).status, 403);
  }
  assert.equal((await post('twitch', 'authorize', '{')).status, 400);
  assert.equal((await post('twitch', 'authorize', 'x'.repeat(17000))).status, 400);
  assert.equal((await post('twitch', 'authorize', { chat: false, donation: false })).status, 400);
  assert.equal(calls.length, 0);
});

test('binds OAuth state to a separate provider cookie and ignores invalid states', async (t) => {
  const calls = mockProvider(t, () => json({ access_token: 'access' }));
  const twitch = await authorize('twitch');
  const chzzk = await authorize('chzzk');
  assert.notEqual(twitch.state, chzzk.state);
  for (const [state, cookie] of [
    ['wrong', twitch.cookie],
    [twitch.state, chzzk.cookie],
    [twitch.state, ''],
  ]) {
    assert.equal((await post('twitch', 'exchange', { code: 'code', state }, { cookie })).status, 400);
  }
  assert.equal(calls.length, 0);
  const target = new URL(twitch.url);
  assert.equal(target.searchParams.get('scope'), 'user:read:chat bits:read');
  const verifier = twitch.cookie.split('.')[1];
  assert.equal(target.searchParams.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'));
});

test('exchanges and refreshes each OAuth provider with the expected request format', async (t) => {
  const calls = mockProvider(t, (url) =>
    url.includes('chzzk')
      ? json({ code: 200, content: { accessToken: 'access', refreshToken: 'renew', expiresIn: 3600 } })
      : json({ access_token: 'access', refresh_token: 'renew', expires_in: 3600 })
  );
  for (const provider of ['twitch', 'chzzk', 'soop']) {
    const auth = await authorize(provider);
    const response = await post(
      provider,
      'exchange',
      { code: 'auth-code', state: auth.state },
      { cookie: auth.cookie }
    );
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.accessToken, 'access');
    assert.equal(result.refreshToken, 'renew');
    assert.equal(result.expiresIn, 3600);
    assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
    assert.doesNotMatch(JSON.stringify(result), /(?:twitch|chzzk|soop)-secret/);
    const exchange = calls.at(-1);
    assert.equal(exchange.init.redirect, 'error');
    if (provider === 'chzzk') {
      assert.equal(exchange.url, 'https://openapi.chzzk.naver.com/auth/v1/token');
      assert.deepEqual(JSON.parse(exchange.init.body), {
        grantType: 'authorization_code',
        clientId: 'chzzk-id',
        clientSecret: 'chzzk-secret',
        code: 'auth-code',
        state: auth.state,
      });
    } else {
      const form = new URLSearchParams(exchange.init.body);
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(form.get('client_id'), `${provider}-id`);
      assert.equal(form.get('client_secret'), `${provider}-secret`);
      assert.equal(form.get('redirect_uri'), `${origin}/api/broadcast/${provider}/callback`);
      assert.equal(form.has('code_verifier'), provider === 'twitch');
    }
    const refresh = await post(provider, 'refresh', { refreshToken: 'renew' });
    assert.equal(refresh.status, 200);
    const renewal = calls.at(-1);
    if (provider === 'chzzk') {
      assert.equal(JSON.parse(renewal.init.body).grantType, 'refresh_token');
      assert.equal(JSON.parse(renewal.init.body).refreshToken, 'renew');
    } else {
      assert.equal(new URLSearchParams(renewal.init.body).get('refresh_token'), 'renew');
    }
  }
  assert.equal(calls.length, 6);
});

test('callback does not reflect query secrets and restricts script execution', async () => {
  for (const provider of ['twitch', 'chzzk', 'soop']) {
    const response = await workerFetch(
      new Request(`${origin}/api/broadcast/${provider}/callback?code=%3Cscript%3Esecret&state=%22evil`),
      env
    );
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(html, /secret|evil/);
    assert.match(response.headers.get('content-security-policy'), /script-src 'nonce-/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  }
});

test('CHZZK session and subscriptions use bearer tokens and encoded session keys', async (t) => {
  const calls = mockProvider(t, (url) =>
    url.endsWith('/auth')
      ? json({ url: 'https://ssio08.nchat.naver.com?auth=secret' })
      : new Response(null, { status: 204 })
  );
  const session = await post('chzzk', 'session', { accessToken: 'user-token' });
  assert.deepEqual(await session.json(), { url: 'https://ssio08.nchat.naver.com?auth=secret' });
  for (const event of ['chat', 'donation']) {
    const response = await post('chzzk', 'subscribe', { accessToken: 'user-token', sessionKey: 'key+value', event });
    assert.equal(response.status, 204);
    const { url, init } = calls.at(-1);
    assert.equal(new URL(url).pathname, `/open/v1/sessions/events/subscribe/${event}`);
    assert.equal(new URL(url).searchParams.get('sessionKey'), 'key+value');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer user-token');
  }
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(
    (await post('chzzk', 'subscribe', { accessToken: 'bad\nheader', sessionKey: 'key', event: 'chat' })).status,
    400
  );
  assert.equal(
    (await post('chzzk', 'subscribe', { accessToken: 'token', sessionKey: 'key', event: 'other' })).status,
    400
  );
  assert.equal(calls.length, 3);
});

test('provider failures do not expose raw bodies or credentials', async (t) => {
  let attempts = 0;
  const calls = mockProvider(t, () => {
    if (++attempts === 2) throw new Error('secret upstream detail');
    return json({ error: 'secret upstream detail' }, 401);
  });
  const response = await post('chzzk', 'session', { accessToken: 'secret-token' });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'auth' });
  const network = await post('chzzk', 'session', { accessToken: 'secret-token' });
  assert.equal(network.status, 502);
  assert.deepEqual(await network.json(), { error: 'network' });
  assert.equal(calls.length, 2);
});
