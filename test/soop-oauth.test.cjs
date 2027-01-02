const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { soop } = loadTypeScriptModule('src/broadcast/server/soop.ts');
const { GrantError } = loadTypeScriptModule('src/broadcast/server/authorization.ts');

const env = { SOOP_CLIENT_ID: 'app-id', SOOP_CLIENT_SECRET: 'secret+/%=' };
const signal = () => new AbortController().signal;

test('SOOP exchanges and rotates grants using form-encoded server requests', async (t) => {
  const calls = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return Response.json({ access_token: 'access', refresh_token: 'rotated', expires_in: 28800, token_type: 'Bearer' });
  });
  assert.equal(soop.registered(env), true);
  assert.equal(soop.registered({ SOOP_CLIENT_ID: 'app-id' }), false);
  const redirect = 'https://roulette.example/api/broadcast/soop/callback';
  const credentials = await soop.exchange(
    env,
    { code: 'one+time', state: 'state', verifier: 'unused', redirect },
    signal()
  );
  assert.deepEqual(credentials, {
    clientId: 'app-id',
    accessToken: 'access',
    refreshToken: 'rotated',
    expiresIn: 28800,
  });
  const first = calls[0];
  assert.equal(first.url, 'https://openapi.sooplive.com/auth/token');
  assert.equal(first.init.method, 'POST');
  assert.equal(first.init.redirect, 'error');
  assert.equal(first.init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const body = new URLSearchParams(first.init.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('client_secret'), env.SOOP_CLIENT_SECRET);
  assert.equal(body.get('code'), 'one+time');
  assert.equal(body.get('redirect_uri'), redirect);
  assert.equal(body.has('state'), false);
  await soop.exchange(env, { refreshToken: 'refresh+token' }, signal());
  const refresh = new URLSearchParams(calls[1].init.body);
  assert.equal(refresh.get('grant_type'), 'refresh_token');
  assert.equal(refresh.get('refresh_token'), 'refresh+token');
  assert.equal(refresh.has('code'), false);
  assert.equal(refresh.has('redirect_uri'), false);
});

test('SOOP rejects missing credentials and failed or malformed token responses', async (t) => {
  let response = new Response(null, { status: 401 });
  const fetch = t.mock.method(global, 'fetch', async () => response);
  await assert.rejects(
    soop.exchange({}, { refreshToken: 'refresh' }, signal()),
    (error) => error instanceof GrantError && error.reason === 'unconfigured'
  );
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(soop.exchange(env, { refreshToken: 'refresh' }, signal()), (error) => error.reason === 'auth');
  response = Response.json({ access_token: 'invalid token' });
  await assert.rejects(soop.exchange(env, { refreshToken: 'refresh' }, signal()), (error) => error.reason === 'auth');
  response = new Response(null, { status: 503 });
  await assert.rejects(
    soop.exchange(env, { refreshToken: 'refresh' }, signal()),
    (error) => error.reason === 'network'
  );
});
