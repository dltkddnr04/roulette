const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { fetch: workerFetch } = loadTypeScriptModule('src/worker.ts');
const { PendingGrants } = loadTypeScriptModule('src/broadcast/server/authorization.ts');
const { oauth } = loadTypeScriptModule('src/broadcast/server/routes.ts');
const { chzzkSession } = loadTypeScriptModule('src/broadcast/server/chzzk.ts');
const origin = 'https://roulette.example';
const room = 'ABCDEFGHJK';
const id = 'a'.repeat(32);
const tab = 'b'.repeat(32);
const settings = { id, chat: true, donation: true };
const bindings = {
  BROADCAST_ORIGIN: origin,
  TWITCH_CLIENT_ID: 'twitch-id',
  TWITCH_CLIENT_SECRET: 'twitch-secret',
  CHZZK_CLIENT_ID: 'chzzk-id',
  CHZZK_CLIENT_SECRET: 'chzzk-secret',
};
const legacyBindings = {
  ...bindings,
  SOOP_CLIENT_ID: 'soop-id',
  SOOP_CLIENT_SECRET: 'soop-secret',
  SOOP_BROWSER: {},
  SOOP_BROWSER_ENABLED: 'true',
};

test('room creation defaults to sharing and rejects ambiguous sources before allocating a room', async () => {
  const modes = [];
  const env = {
    ROOMS: {
      getByName() {
        return {
          async fetch(req) {
            modes.push((await req.json()).mode);
            return new Response(null);
          },
        };
      },
    },
  };
  const create = (query) =>
    workerFetch(new Request(`${origin}/api/rooms${query}`, { method: 'POST', headers: { origin } }), env);
  for (const query of ['', '?mode=sharing', '?mode=broadcast', '?mode=both']) {
    assert.equal((await create(query)).status, 200);
  }
  for (const query of ['?mode=', '?mode=stream', '?mode=sharing&mode=broadcast', '?mode=both&mode=both']) {
    const response = await create(query);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'invalid_mode');
  }
  assert.deepEqual(modes, ['sharing', 'sharing', 'broadcast', 'both']);
});

function fixture(t, config = bindings) {
  const pending = new PendingGrants();
  t.after(() => pending.clear());
  const env = {
    ...config,
    ROOMS: {
      getByName(name) {
        return {
          async fetch(req) {
            if (name !== room) return new Response(null, { status: 403 });
            const url = new URL(req.url);
            const [, source, action] = /^\/internal\/broadcast\/(\w+)\/(\w+)$/.exec(url.pathname);
            const data = await req.json();
            if (action === 'authorize') {
              if (req.headers.get('authorization') !== 'Bearer host-token' || req.headers.get('x-room-session') !== tab)
                return new Response(null, { status: 403 });
              assert.deepEqual(Object.keys(data).sort(), ['chat', 'donation', 'id']);
              return pending.begin(oauth[source], env, name, url.origin, data);
            }
            assert.equal(action, 'callback');
            const result = pending.receive(oauth[source], data, url.origin);
            return Response.json(result ?? {}, { status: result ? 200 : 403 });
          },
        };
      },
    },
  };
  const post = (resource, body = settings, headers = {}, site = origin) =>
    workerFetch(
      new Request(`${site}/api/rooms/${room}/broadcast/${resource}`, {
        method: 'POST',
        headers: {
          origin: site,
          authorization: 'Bearer host-token',
          'X-Room-Session': tab,
          'content-type': 'application/json',
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      env
    );
  async function authorize(source, options = {}) {
    const response = await post(`${source}/authorize`, { ...settings, ...options });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie');
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['state', 'url']);
    assert.match(
      cookie,
      new RegExp(
        `^mr_oauth_${source}=${room}\\.([\\w-]{43}); Path=/api/broadcast/${source}/callback; HttpOnly; SameSite=Lax; Max-Age=300; Secure$`
      )
    );
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(JSON.stringify(body), /secret|verifier/);
    return { ...body, cookie: cookie.split(';')[0] };
  }
  async function callback(source, cookie, search) {
    const response = await workerFetch(
      new Request(`${origin}/api/broadcast/${source}/callback?${search}`, { headers: { cookie } }),
      env
    );
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(response.headers.get('content-security-policy'), /script-src 'nonce-/);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
    assert.doesNotMatch(html, /auth-code|secret|accessToken|refreshToken|bad-value|code_verifier/);
    assert.match(html, /history\.replaceState/);
    return /ticket:expected==="[\w-]{43}" \? "([\w-]{43})"/.exec(html)?.[1];
  }
  return { post, authorize, callback, pending };
}

function mockProvider(t, handler) {
  const calls = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  });
  return calls;
}

test('availability requires registered apps and the configured origin', async (t) => {
  const calls = mockProvider(t, () => Response.json({}));
  const list = async (env, site = origin) => {
    const response = await workerFetch(new Request(`${site}/api/broadcast/platforms`), env);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  assert.deepEqual(await list({}), { available: ['toonation'] });
  assert.deepEqual(await list(bindings, 'https://preview.example'), { available: ['toonation'] });
  assert.deepEqual(await list(legacyBindings), { available: ['twitch', 'chzzk', 'soop', 'toonation'] });
  assert.deepEqual(
    await list({
      ...bindings,
      CHZZK_CLIENT_SECRET: undefined,
      TWITCH_CLIENT_SECRET: undefined,
    }),
    { available: ['twitch', 'toonation'] }
  );
  assert.deepEqual(await list(bindings), { available: ['twitch', 'chzzk', 'toonation'] });
  const { post } = fixture(t, { BROADCAST_ORIGIN: origin });
  for (const provider of ['twitch', 'chzzk']) {
    const response = await post(`${provider}/authorize`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'unconfigured' });
  }
  assert.equal(calls.length, 0);
});

test('SOOP authorization uses the registered app and requires an exact callback state', async (t) => {
  const calls = mockProvider(t, () => Response.json({}));
  const { authorize, callback, post } = fixture(t, legacyBindings);
  const auth = await authorize('soop');
  const url = new URL(auth.url);
  assert.equal(url.origin + url.pathname, 'https://openapi.sooplive.com/auth/code');
  assert.equal(url.searchParams.get('client_id'), 'soop-id');
  assert.equal(url.searchParams.get('scope'), 'broad_access_chatinfo');
  assert.equal(url.searchParams.get('state'), auth.state);
  assert.equal(url.searchParams.has('client_secret'), false);
  assert.equal(await callback('soop', auth.cookie, new URLSearchParams({ code: 'code' })), undefined);
  const next = await authorize('soop');
  assert.ok(await callback('soop', next.cookie, new URLSearchParams({ code: 'code', state: next.state })));
  assert.equal((await post('soop/refresh')).status, 404);
  assert.equal(calls.length, 0);
});

test('OAuth providers require the matching state', async (t) => {
  const { authorize, callback } = fixture(t, legacyBindings);
  for (const provider of ['twitch', 'chzzk', 'soop']) {
    for (const state of [undefined, 'wrong']) {
      const auth = await authorize(provider);
      const query = new URLSearchParams({ code: 'auth-code', ...(state && { state }) });
      assert.equal(await callback(provider, auth.cookie, query), undefined);
    }
  }
});

test('public token, subscription and relay endpoints are closed even for the host', async (t) => {
  const { post } = fixture(t);
  const calls = mockProvider(t, () => Response.json({}));
  for (const path of [
    'twitch/exchange',
    'twitch/refresh',
    'chzzk/session',
    'chzzk/subscribe',
    'soop/refresh',
    'toonation/listen',
    'toonation/authorize',
    'constructor/authorize',
  ]) {
    assert.equal(
      (await post(path, { accessToken: 'example', url: 'https://toon.at/widget/alertbox/example' })).status,
      404
    );
  }
  assert.equal(calls.length, 0);
});

test('authorization requires bounded JSON, valid scopes, the trusted site and the active host tab', async (t) => {
  const { post } = fixture(t);
  const path = 'twitch/authorize';
  for (const headers of [
    { origin: 'https://other.example' },
    { origin: 'null' },
    { authorization: 'Bearer visitor' },
    { authorization: 'Basic abc' },
    { 'x-room-session': 'f'.repeat(32) },
    { 'x-room-session': '' },
    { 'content-type': 'text/plain' },
  ])
    assert.equal((await post(path, settings, headers)).status, 403);
  for (const value of [
    '{',
    'x'.repeat(2049),
    { ...settings, chat: false, donation: false },
    { ...settings, id: 'bad' },
  ]) {
    assert.equal((await post(path, value)).status, 400);
  }
  assert.equal((await post(path, settings, {}, 'https://preview.example')).status, 403);
  assert.equal((await post(path, { ...settings, clientId: 'ignored', redirect: 'https://other.example' })).status, 200);
});

test('OAuth links request only the selected permissions and use fixed provider and callback URLs', async (t) => {
  const { authorize } = fixture(t);
  for (const [provider, options, domain, scope] of [
    ['twitch', { donation: false }, 'id.twitch.tv', 'user:read:chat'],
    ['twitch', { chat: false }, 'id.twitch.tv', 'bits:read'],
    ['chzzk', {}, 'chzzk.naver.com', null],
  ]) {
    const { url, state } = await authorize(provider, options);
    const target = new URL(url);
    assert.equal(target.protocol, 'https:');
    assert.equal(target.host, domain);
    assert.equal(target.searchParams.get('scope'), scope);
    assert.equal(target.searchParams.get('state'), state);
    assert.equal(
      target.searchParams.get(provider === 'twitch' ? 'redirect_uri' : 'redirectUri'),
      `${origin}/api/broadcast/${provider}/callback`
    );
  }
});

test('callback binds room, cookie, state, provider, link and scopes to a single-use server grant', async (t) => {
  const { authorize, callback, pending } = fixture(t);
  const { cookie, state, url } = await authorize('twitch');
  const other = await authorize('chzzk');
  const query = `code=auth-code&state=${state}`;
  for (const wrong of [
    '',
    other.cookie,
    cookie.replace(room, 'AAAAAAAABB'),
    `${cookie}.extra`,
    `${cookie.split('.')[0]}.${'z'.repeat(43)}`,
  ]) {
    assert.equal(await callback('twitch', wrong, query), undefined);
  }
  assert.equal(
    pending.receive(oauth.twitch, { proof: cookie.split('.')[1], state, code: 'auth-code' }, 'https://other.example'),
    null
  );
  const ticket = await callback('twitch', cookie, query);
  assert.ok(ticket);
  assert.equal(await callback('twitch', cookie, query), undefined);
  assert.equal(pending.take('chzzk', id, ticket, true, true), null);
  assert.equal(pending.take('twitch', tab, ticket, true, true), null);
  assert.equal(pending.take('twitch', id, ticket, false, true), null);
  assert.equal(pending.take('twitch', id, state, true, true), null);
  const grant = pending.take('twitch', id, ticket, true, true);
  assert.equal(grant.code, 'auth-code');
  assert.equal(grant.state, state);
  assert.ok(!cookie.includes(grant.verifier));
  assert.equal(
    new URL(url).searchParams.get('code_challenge'),
    createHash('sha256').update(grant.verifier).digest('base64url')
  );
  assert.equal(pending.take('twitch', id, ticket, true, true), null);
});

test('invalid and duplicate callback parameters, cancellation, replacement and expiry fail closed', async (t) => {
  const { authorize, callback, pending } = fixture(t);
  for (const bad of [
    'state=bad-value',
    'state=bad-value&state=bad-value',
    'error=access_denied',
    'code=bad-value',
    '',
  ]) {
    const { cookie, state } = await authorize('twitch');
    const value = bad.startsWith('state=') || !bad ? bad : `state=${state}&${bad}`;
    assert.equal(await callback('twitch', cookie, `code=auth-code&${value}`), undefined);
    assert.equal(await callback('twitch', cookie, `code=auth-code&state=${state}`), undefined);
  }
  const old = await authorize('chzzk');
  const next = await authorize('chzzk');
  const query = (state) => `code=auth-code&state=${state}`;
  assert.equal(await callback('chzzk', old.cookie, query(old.state)), undefined);
  pending.cancel('chzzk', id);
  assert.equal(await callback('chzzk', next.cookie, query(next.state)), undefined);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const start = await authorize('chzzk');
  now += 300001;
  assert.equal(await callback('chzzk', start.cookie, query(start.state)), undefined);
  const valid = await authorize('chzzk');
  const ticket = await callback('chzzk', valid.cookie, query(valid.state));
  assert.ok(ticket);
  now += 30001;
  assert.equal(pending.take('chzzk', id, ticket, true, true), null);
});

test('server exchanges and refreshes each grant without a public token response', async (t) => {
  const { authorize, callback, pending } = fixture(t);
  const calls = mockProvider(t, (url) =>
    url.includes('chzzk')
      ? Response.json({ code: 200, content: { accessToken: 'access', refreshToken: 'renew', expiresIn: 3600 } })
      : Response.json({ access_token: 'access', refresh_token: 'renew', expires_in: 3600 })
  );
  for (const provider of ['twitch', 'chzzk']) {
    const auth = await authorize(provider);
    const ticket = await callback(provider, auth.cookie, `code=auth-code&state=${auth.state}`);
    assert.ok(ticket);
    const grant = pending.take(provider, id, ticket, true, true);
    const signal = new AbortController().signal;
    const result = await oauth[provider].exchange(bindings, grant, signal);
    assert.deepEqual(result, {
      clientId: `${provider}-id`,
      accessToken: 'access',
      refreshToken: 'renew',
      expiresIn: 3600,
    });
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
    await oauth[provider].exchange(bindings, { refreshToken: result.refreshToken }, signal);
    const renewal = calls.at(-1);
    if (provider === 'chzzk') {
      assert.equal(JSON.parse(renewal.init.body).grantType, 'refresh_token');
      assert.equal(JSON.parse(renewal.init.body).refreshToken, 'renew');
    } else {
      assert.equal(new URLSearchParams(renewal.init.body).get('refresh_token'), 'renew');
    }
  }
  assert.equal(calls.length, 4);
});

test('CHZZK server subscriptions encode session keys and reject invalid headers or events', async (t) => {
  const calls = mockProvider(t, (url) =>
    url.endsWith('/auth')
      ? Response.json({ url: 'https://ssio08.nchat.naver.com?auth=secret' })
      : new Response(null, { status: 204 })
  );
  const request = (action, data) =>
    chzzkSession(action, { accessToken: 'user-token', ...data }, new AbortController().signal);
  const session = await request('session');
  assert.deepEqual(await session.json(), { url: 'https://ssio08.nchat.naver.com?auth=secret' });
  for (const event of ['chat', 'donation']) {
    const response = await request('subscribe', { sessionKey: 'key+value', event });
    assert.equal(response.status, 204);
    const { url, init } = calls.at(-1);
    assert.equal(new URL(url).pathname, `/open/v1/sessions/events/subscribe/${event}`);
    assert.equal(new URL(url).searchParams.get('sessionKey'), 'key+value');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer user-token');
  }
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(
    (await request('subscribe', { accessToken: 'bad\nheader', sessionKey: 'key', event: 'chat' })).status,
    400
  );
  assert.equal((await request('subscribe', { sessionKey: 'key', event: 'other' })).status, 400);
  assert.equal(calls.length, 3);
});

test('provider error responses are reduced to known error codes', async (t) => {
  mockProvider(t, () => Response.json({ error: 'secret upstream detail' }, { status: 401 }));
  const signal = new AbortController().signal;
  await assert.rejects(oauth.twitch.exchange(bindings, { refreshToken: 'sensitive' }, signal), { message: 'auth' });
  const response = await chzzkSession('session', { accessToken: 'sensitive' }, signal);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'auth' });
});

test('browser room creation and socket upgrades reject foreign origins before accessing a room', async () => {
  for (const other of ['https://other.example', 'null']) {
    for (const [pathname, method] of [
      ['/api/rooms', 'POST'],
      [`/api/rooms/${room}/ws`, 'GET'],
    ]) {
      const response = await workerFetch(
        new Request(origin + pathname, { method, headers: { origin: other, upgrade: 'websocket' } }),
        {}
      );
      assert.equal(response.status, 403);
    }
  }
});
