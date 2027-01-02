// The test provider owns its end of each WebSocket in a different Durable
// Object. This exercises real HTTP upgrades and cross-request socket lifetimes.
const packet = (name, data) => `42${JSON.stringify([name, JSON.stringify(data)])}`;
const done = () => new Response(null, { status: 204 });
const denied = () => Response.json({ error: 'private-provider-error' }, { status: 401 });

function soopFrame(code, fields = [], retCode = 0) {
  const encoder = new TextEncoder();
  const body = encoder.encode(fields.length ? `\x0c${fields.join('\x0c')}\x0c` : '\x0c');
  const header = encoder.encode(
    `\x1b\t${String(code).padStart(4, '0')}${String(body.length).padStart(6, '0')}${String(retCode).padStart(2, '0')}`
  );
  const bytes = new Uint8Array(header.length + body.length);
  bytes.set(header);
  bytes.set(body, header.length);
  return bytes.buffer;
}

function soopDecode(data) {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : null;
  if (!bytes || bytes.length < 15 || bytes[0] !== 27 || bytes[1] !== 9 || bytes[14] !== 12) return null;
  const header = String.fromCharCode(...bytes.subarray(2, 14));
  if (!/^\d{12}$/.test(header) || Number(header.slice(4, 10)) !== bytes.length - 14) return null;
  return {
    code: Number(header.slice(0, 4)),
    fields: new TextDecoder().decode(bytes.subarray(15)).replace(/\f$/, '').split('\x0c'),
  };
}

export class MockProvider {
  sockets = new Map();
  originals = [];
  exchanges = 0;
  renewals = 0;
  pongs = 0;
  subscriptions = new Set();

  socket(source, handshake, onMessage, protocol) {
    const [client, provider] = Object.values(new WebSocketPair());
    provider.binaryType = 'arraybuffer';
    provider.accept();
    this.sockets.set(source, provider);
    provider.addEventListener('close', () => {
      if (this.sockets.get(source) === provider) this.sockets.delete(source);
      try {
        provider.close(1000);
      } catch {}
    });
    provider.addEventListener('message', ({ data }) => {
      if (onMessage) return onMessage(data, provider);
      if (data === '2') provider.send('3');
      if (data === '#ping') provider.send('#pong');
      if (data === '#pong') this.pongs++;
    });
    for (const frame of handshake) provider.send(frame);
    return new Response(null, {
      status: 101,
      webSocket: client,
      ...(protocol && { headers: { 'Sec-WebSocket-Protocol': protocol } }),
    });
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
    if (url.pathname.startsWith('/api/__fixture__/')) {
      const { source, frames, disconnect } = await req.json();
      if (!source)
        return Response.json({
          active: [...this.sockets.keys()].sort(),
          originals: this.originals,
          exchanges: this.exchanges,
          renewals: this.renewals,
          pongs: this.pongs,
          subscriptions: [...this.subscriptions].sort(),
        });
      const socket = this.sockets.get(source);
      if (!socket) return new Response(null, { status: 409 });
      if (disconnect) socket.close(1000, 'fixture disconnect');
      else
        for (const frame of frames) {
          if (typeof frame === 'string') socket.send(frame);
          else if (source === 'soop' && Number.isInteger(frame?.code))
            socket.send(soopFrame(frame.code, frame.fields, frame.retCode));
        }
      return done();
    }
    if (url.href === 'https://toon.at/widget/alertbox/fixture-key' && req.method === 'GET')
      return new Response('<html>{"payload":"private-overlay-payload"}</html>');
    if (url.href === 'https://ws.toon.at/private-overlay-payload' && upgrade)
      return this.socket('toonation', ['#ping']);
    if (url.href === 'https://id.twitch.tv/oauth2/token') return this.tokens('twitch', req);
    if (url.href === 'https://openapi.chzzk.naver.com/auth/v1/token') return this.tokens('chzzk', req);
    if (url.href === 'https://openapi.sooplive.com/auth/token') return this.tokens('soop', req);
    if (url.href === 'https://openapi.sooplive.com/broad/access/chatinfo') {
      const form = await req.formData();
      if (form.get('access_token') !== 'test-access-soop' || req.method !== 'POST') return denied();
      return Response.json({
        result: 1,
        data: [{ chat_ip: '1.2.3.4', chat_port: 8000, chat_no: 123, id: 'owner', key: 'ticket', broad_no: 456 }],
      });
    }
    if (url.href === 'https://chat-01020304.sooplive.com:8001/Websocket/owner' && upgrade) {
      if (req.headers.get('sec-websocket-protocol') !== 'chat') return denied();
      let phase = 0;
      return this.socket(
        'soop',
        [],
        (data, socket) => {
          const frame = soopDecode(data);
          if (phase === 0 && frame?.code === 16 && frame.fields[0] === 'test-access-soop' && frame.fields[1] === '16') {
            phase = 1;
            // A gift delivered before the room join must never reach the roster.
            socket.send(soopFrame(18, ['owner', 'ignored', 'Ignored', '900', 'fan']));
            socket.send(soopFrame(1));
          } else if (
            phase === 1 &&
            frame?.code === 2 &&
            frame.fields[0] === '123' &&
            frame.fields[1] === 'ticket' &&
            frame.fields[4]?.includes('soopMockSecret')
          ) {
            phase = 2;
            socket.send(soopFrame(2, ['123', 'owner']));
          } else if (phase === 2 && frame?.code === 0) socket.send(soopFrame(0));
          else socket.close(1008, 'invalid fixture handshake');
        },
        'chat'
      );
    }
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
    if (url.hostname === 'static-cdn.jtvnw.net' && url.pathname.endsWith('-300x300.png')) this.originals.push('twitch');
    if (url.hostname === 'nng-phinf.pstatic.net' && !url.searchParams.has('type')) this.originals.push('chzzk');
    if (
      url.href === 'https://nng-phinf.pstatic.net/private-photo.png?type=w160' ||
      url.href === 'https://static-cdn.jtvnw.net/private-photo-profile_image-300x300.png' ||
      url.href === 'https://nng-phinf.pstatic.net/private-photo.png' ||
      url.href === 'https://static-cdn.jtvnw.net/private-photo-profile_image-70x70.png' ||
      url.href === 'https://nng-phinf.pstatic.net/private-photo.png?type=f120_120'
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
      return this.socket('twitch', [
        JSON.stringify({
          metadata: { message_type: 'session_welcome' },
          payload: { session: { id: 'private-twitch-session', keepalive_timeout_seconds: 120 } },
        }),
      ]);
    }
    if (
      url.href === 'https://api.twitch.tv/helix/eventsub/subscriptions' &&
      /^Bearer test-access-twitch(-renewed)?$/.test(auth)
    ) {
      const body = await req.json();
      if (
        body.transport.session_id !== 'private-twitch-session' ||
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
      if (event && url.searchParams.get('sessionKey') === 'private+session') {
        this.subscriptions.add(event);
        this.sockets
          .get('chzzk')
          .send(packet('SYSTEM', { type: 'subscribed', data: { eventType: event.toUpperCase(), channelId: 'owner' } }));
        return done();
      }
    }
    if (
      url.host === 'ssio08.nchat.naver.com' &&
      upgrade &&
      url.searchParams.get('auth') === 'private-auth' &&
      url.searchParams.get('EIO') === '3'
    ) {
      return this.socket('chzzk', [
        `0${JSON.stringify({ sid: 's-2', pingInterval: 30000, pingTimeout: 25000 })}`,
        '40',
        packet('SYSTEM', { type: 'connected', data: { sessionKey: 'private+session' } }),
      ]);
    }
    return denied();
  }
}

export default { fetch: (request, env) => env.FAKES.getByName('local').fetch(request) };
