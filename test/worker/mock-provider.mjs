// The test provider owns its end of each WebSocket in a different Durable
// Object. This exercises real HTTP upgrades and cross-request socket lifetimes.
const packet = (name, data) => `42${JSON.stringify([name, JSON.stringify(data)])}`;
const done = () => new Response(null, { status: 204 });
const denied = () => Response.json({ error: 'private-provider-error' }, { status: 401 });

export class MockProvider {
  sockets = new Map();
  serials = new Map();
  exchanges = 0;
  renewals = 0;
  pongs = 0;
  subscriptions = new Set();

  socket(source, handshake) {
    const leg = (this.serials.get(source) ?? 0) + 1;
    this.serials.set(source, leg);
    const [client, provider] = Object.values(new WebSocketPair());
    provider.accept();
    let sockets = this.sockets.get(source);
    if (!sockets) {
      sockets = new Map();
      this.sockets.set(source, sockets);
    }
    sockets.set(leg, provider);
    provider.addEventListener('close', () => {
      sockets.delete(leg);
      if (!sockets.size) this.sockets.delete(source);
      try {
        provider.close(1000);
      } catch {}
    });
    provider.addEventListener('message', ({ data }) => {
      if (data === '2') provider.send('3');
      if (data === '#ping') provider.send('#pong');
      if (data === '#pong') this.pongs++;
    });
    for (const frame of typeof handshake === 'function' ? handshake(leg) : handshake) provider.send(frame);
    return new Response(null, { status: 101, webSocket: client });
  }

  session(source, leg) {
    const base = source === 'twitch' ? 'private-twitch-session' : 'private+session';
    return leg === 1 ? base : `${base}-${leg}`;
  }

  sessionSocket(source, session) {
    for (const [leg, socket] of this.sockets.get(source) ?? []) {
      if (this.session(source, leg) === session) return socket;
    }
  }

  async tokens(source, req) {
    const params = source === 'chzzk' ? await req.json() : Object.fromEntries(await req.formData());
    if ((params.client_id ?? params.clientId) !== `${source}Example`) return denied();
    if (source !== 'twitch' && (params.client_secret ?? params.clientSecret) !== `${source}MockSecret`) return denied();
    const expired = source === 'twitch' && params.code === 'rotate-token';
    const grant = params.grant_type ?? params.grantType;
    const refresh = grant === 'refresh_token';
    if (refresh) {
      if ((params.refresh_token ?? params.refreshToken) !== `test-refresh-${source}`) return denied();
      this.renewals++;
    } else {
      if (grant !== 'authorization_code' || (!expired && params.code !== `${source}-code`)) return denied();
      if (source === 'twitch' && !/^[\w-]{43}$/.test(params.code_verifier)) return denied();
      if (source === 'chzzk' && !params.state) return denied();
      this.exchanges++;
    }
    const access = expired ? 'expired' : `test-access-${source}${refresh ? '-renewed' : ''}`;
    const next = `test-refresh-${source}`;
    return source === 'chzzk'
      ? Response.json({ code: 200, content: { accessToken: access, refreshToken: next, expiresIn: 3600 } })
      : Response.json({ access_token: access, refresh_token: next, expires_in: 3600 });
  }

  async fetch(req) {
    const url = new URL(req.url);
    const upgrade = req.headers.get('upgrade') === 'websocket';
    const auth = req.headers.get('authorization');
    // Test-only bridge. Reuse the same provider handshake validation as the
    // worker fixtures, including the complete original provider URL.
    if (url.pathname === '/api/__fixture__/socket' && upgrade) {
      let upstream;
      try {
        upstream = new URL(url.searchParams.get('url'));
      } catch {
        return denied();
      }
      if (
        upstream.href !== 'wss://eventsub.wss.twitch.tv/ws' &&
        upstream.href !== 'wss://ws.toon.at/private-overlay-payload' &&
        !(upstream.protocol === 'wss:' && upstream.hostname === 'ssio08.nchat.naver.com')
      )
        return denied();
      upstream.protocol = 'https:';
      return this.fetch(new Request(upstream, { headers: { upgrade: 'websocket' } }));
    }
    if (url.pathname.startsWith('/api/__fixture__/')) {
      const { source, frames, disconnect, leg } = await req.json();
      if (!source)
        return Response.json({
          active: [...this.sockets.keys()].sort(),
          legs: Object.fromEntries(
            [...this.sockets].map(([key, sockets]) => [key, [...sockets.keys()].sort((a, b) => a - b)])
          ),
          exchanges: this.exchanges,
          renewals: this.renewals,
          pongs: this.pongs,
          subscriptions: [...this.subscriptions].sort(),
        });
      const sockets = this.sockets.get(source);
      const selected = leg === undefined ? [...(sockets?.values() ?? [])] : [sockets?.get(leg)].filter(Boolean);
      if (!selected.length) return new Response(null, { status: 409 });
      for (const socket of selected) {
        if (disconnect) socket.close(1000, 'fixture disconnect');
        else for (const frame of frames) socket.send(frame);
      }
      return done();
    }
    if (url.href === 'https://toon.at/widget/alertbox/fixture-key' && req.method === 'GET')
      return new Response('<html>{"payload":"private-overlay-payload"}</html>');
    if (url.href === 'https://ws.toon.at/private-overlay-payload' && upgrade)
      return this.socket('toonation', ['#ping']);
    if (url.href === 'https://id.twitch.tv/oauth2/token') return this.tokens('twitch', req);
    if (url.href === 'https://openapi.chzzk.naver.com/auth/v1/token') return this.tokens('chzzk', req);
    if (url.href === 'https://id.twitch.tv/oauth2/validate' && /^OAuth test-access-twitch(-renewed)?$/.test(auth)) {
      return Response.json({
        client_id: 'twitchExample',
        user_id: '230',
        expires_in: 3600,
        scopes: ['user:read:chat', 'bits:read'],
      });
    }
    if (
      url.host === 'api.twitch.tv' &&
      url.pathname === '/helix/users' &&
      /^Bearer test-access-twitch(-renewed)?$/.test(auth) &&
      req.headers.get('Client-Id') === 'twitchExample'
    ) {
      return Response.json({
        data: url.searchParams.getAll('id').map((id) => ({
          id,
          profile_image_url: 'https://static-cdn.jtvnw.net/private-photo-profile_image-300x300.png',
        })),
      });
    }
    if (
      url.host === 'openapi.chzzk.naver.com' &&
      url.pathname === '/open/v1/channels' &&
      req.headers.get('Client-Id') === 'chzzkExample' &&
      req.headers.get('Client-Secret') === 'chzzkMockSecret'
    ) {
      return Response.json({
        code: 200,
        content: {
          data: (url.searchParams.get('channelIds') ?? '').split(',').map((channelId) => ({
            channelId,
            channelImageUrl: 'https://nng-phinf.pstatic.net/private-photo.png',
          })),
        },
      });
    }
    if (
      url.href === 'https://static-cdn.jtvnw.net/private-photo-profile_image-70x70.png' ||
      url.href === 'https://nng-phinf.pstatic.net/private-photo.png'
    ) {
      if (auth || req.headers.has('Client-Secret') || req.headers.has('Client-Id') || req.headers.has('Cookie'))
        return denied();
      const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAFElEQVR4AWISOt34H4aZGJAACgcAAAD//yMmOXsAAAAGSURBVAMA43MHHpFR+BUAAAAASUVORK5CYII=';
      return new Response(
        Uint8Array.from(atob(png), (char) => char.charCodeAt(0)),
        { headers: { 'Content-Type': 'image/png' } }
      );
    }
    if (url.href === 'https://eventsub.wss.twitch.tv/ws' && upgrade) {
      return this.socket('twitch', (leg) => [
        JSON.stringify({
          metadata: { message_type: 'session_welcome' },
          payload: { session: { id: this.session('twitch', leg), keepalive_timeout_seconds: 120 } },
        }),
      ]);
    }
    if (
      url.href === 'https://api.twitch.tv/helix/eventsub/subscriptions' &&
      /^Bearer test-access-twitch(-renewed)?$/.test(auth)
    ) {
      const body = await req.json();
      if (
        !this.sessionSocket('twitch', body.transport.session_id) ||
        body.condition.broadcaster_user_id !== '230' ||
        req.headers.get('Client-Id') !== 'twitchExample'
      )
        return denied();
      this.subscriptions.add(body.type);
      return Response.json({ data: [] }, { status: 202 });
    }
    if (url.host === 'openapi.chzzk.naver.com' && /^Bearer test-access-chzzk(-renewed)?$/.test(auth)) {
      if (url.pathname === '/open/v1/sessions/auth')
        return Response.json({ code: 200, content: { url: 'https://ssio08.nchat.naver.com?auth=private-auth' } });
      const event = /^\/open\/v1\/sessions\/events\/subscribe\/(chat|donation)$/.exec(url.pathname)?.[1];
      const socket = this.sessionSocket('chzzk', url.searchParams.get('sessionKey'));
      if (event && socket) {
        this.subscriptions.add(event);
        socket.send(
          packet('SYSTEM', { type: 'subscribed', data: { eventType: event.toUpperCase(), channelId: 'owner' } })
        );
        return done();
      }
    }
    if (
      url.host === 'ssio08.nchat.naver.com' &&
      upgrade &&
      url.searchParams.get('auth') === 'private-auth' &&
      url.searchParams.get('EIO') === '3'
    ) {
      return this.socket('chzzk', (leg) => [
        `0${JSON.stringify({ sid: 's-2', pingInterval: 30000, pingTimeout: 25000 })}`,
        '40',
        packet('SYSTEM', { type: 'connected', data: { sessionKey: this.session('chzzk', leg) } }),
      ]);
    }
    return denied();
  }
}

export default { fetch: (request, env) => env.FAKES.getByName('local').fetch(request) };
