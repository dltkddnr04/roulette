const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { getProfilePhotos } = loadTypeScriptModule('src/broadcast/server/profilePhotos.ts');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGNQrjjxnxLMMGrAqAGjBgwXAwDqi2IfD4v8wgAAAABJRU5ErkJggg==',
  'base64'
);
const jpeg = Buffer.from(
  '/9j/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD8yfgX8ALr4sy3cv2pbGxsdokmK7yWfOFVcjnjJrmvjp8Fbz4Uawmm3E63cFzH5sEyjbuXOCCvOCD1ra+CPx+1L4TTXS29ul7Z3oXzYXJX5kztZWHQjJrnPjb8adS+K+rpqeoRpbxW6eVBBGSVRc5PJ5JJ6mvEisT9Zd/gP0upLJ/7Hio3+sX13/4a1vnc/9k=',
  'base64'
);
const connection = () => ({ clientId: 'client', accessToken: 'token', signal: new AbortController().signal });
const env = { CHZZK_CLIENT_ID: 'client', CHZZK_CLIENT_SECRET: 'secret' };

function mock(t, handler) {
  const previous = global.fetch;
  const requests = [];
  global.fetch = async (input, init) => {
    const url = new URL(input);
    requests.push({ url, init });
    return handler(url, init);
  };
  t.after(() => {
    global.fetch = previous;
  });
  return requests;
}

test('Twitch resolves exact requested IDs and fetches images without credentials', async (t) => {
  const requests = mock(t, (url, init) => {
    if (url.hostname === 'api.twitch.tv') {
      assert.deepEqual(url.searchParams.getAll('id'), ['123', '456']);
      assert.equal(init.headers.Authorization, 'Bearer token');
      assert.equal(init.headers['Client-Id'], 'client');
      assert.equal(init.redirect, 'error');
      return Response.json({
        data: [
          { id: '123', profile_image_url: 'https://static-cdn.jtvnw.net/a-profile_image-300x300.png' },
          { id: '999', profile_image_url: 'https://static-cdn.jtvnw.net/unrequested.png' },
          { id: '456', profile_image_url: 'https://static-cdn.jtvnw.net/b.jpg' },
        ],
      });
    }
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers, undefined);
    return new Response(url.pathname.endsWith('.png') ? png : jpeg);
  });
  const result = [];
  await getProfilePhotos('twitch', ['123', '456', '123', '0', '../bad'], {}, connection(), (...args) =>
    result.push(args)
  );
  assert.deepEqual(result.map(([id]) => id).sort(), ['123']);
  assert.ok(result.every(([, data]) => /^data:image\/(png|jpeg);base64,/.test(data)));
  assert.equal(requests.length, 2);
  assert.ok(requests.some(({ url }) => url.pathname === '/a-profile_image-70x70.png'));
});

test('CHZZK batches client-authenticated lookups and matches channel IDs', async (t) => {
  const ids = Array.from({ length: 23 }, (_, i) => `user${i}`);
  const requests = mock(t, (url, init) => {
    if (url.hostname === 'openapi.chzzk.naver.com') {
      assert.equal(init.headers['Client-Secret'], 'secret');
      assert.equal(init.headers.Authorization, undefined);
      const batch = url.searchParams.get('channelIds').split(',');
      assert.ok(batch.length <= 20);
      return Response.json({
        code: 200,
        content: {
          data: batch.map((id) => ({
            channelId: id,
            channelImageUrl: `https://nng-phinf.pstatic.net/${id}.png`,
          })),
        },
      });
    }
    return new Response(png);
  });
  const result = [];
  await getProfilePhotos('chzzk', ids, env, connection(), (...args) => result.push(args));
  assert.equal(result.length, 23);
  assert.equal(requests.filter(({ url }) => url.hostname === 'openapi.chzzk.naver.com').length, 2);
});

test('rejects unsafe URLs, unknown IDs, oversized and invalid images', async (t) => {
  const urls = [
    'https://static-cdn.jtvnw.net.evil.test/a',
    'https://static-cdn.jtvnw.net@evil.test/a',
    'https://static-cdn.jtvnw.net:443/a',
    'http://static-cdn.jtvnw.net/a',
    'https://static-cdn.jtvnw.net/large-profile_image-300x300.png',
    'https://static-cdn.jtvnw.net/invalid-profile_image-300x300.png',
  ];
  const requests = mock(t, (url) => {
    if (url.hostname === 'api.twitch.tv')
      return Response.json({
        data: urls.map((u, i) => ({
          id: String(i + 1),
          profile_image_url: u,
        })),
      });
    return new Response(url.pathname.startsWith('/large-') ? Buffer.alloc(65537) : Buffer.from('not an image'));
  });
  let count = 0;
  await getProfilePhotos(
    'twitch',
    urls.map((_, i) => String(i + 1)),
    {},
    connection(),
    () => count++
  );
  assert.equal(count, 0);
  assert.equal(requests.length, 3);
});

test('cancellation and missing CHZZK credentials do not make requests', async (t) => {
  const requests = mock(t, () => {
    throw new Error('unexpected');
  });
  const c = connection();
  await getProfilePhotos('chzzk', ['user1'], {}, c, () => assert.fail());
  const controller = new AbortController();
  controller.abort();
  await getProfilePhotos('twitch', ['123'], {}, { ...c, signal: controller.signal }, () => assert.fail());
  assert.equal(requests.length, 0);
});

test('image failures are isolated and downloads have at most three concurrent requests', async (t) => {
  let active = 0;
  let maximum = 0;
  mock(t, async (url) => {
    if (url.hostname === 'api.twitch.tv')
      return Response.json({
        data: Array.from({ length: 8 }, (_, i) => ({
          id: String(i + 1),
          profile_image_url: `https://static-cdn.jtvnw.net/${i + 1}-profile_image-300x300.png`,
        })),
      });
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    if (url.pathname.startsWith('/2-')) throw new Error('network');
    return new Response(png);
  });
  const result = [];
  await getProfilePhotos(
    'twitch',
    Array.from({ length: 8 }, (_, i) => String(i + 1)),
    {},
    connection(),
    (...args) => result.push(args)
  );
  assert.equal(result.length, 7);
  assert.equal(maximum, 3);
});

test('CHZZK requests a small image before the multi-megabyte original and sends no credentials to the CDN', async (t) => {
  const requests = mock(t, (url) => {
    if (url.hostname === 'openapi.chzzk.naver.com')
      return Response.json({
        content: {
          data: [
            {
              channelId: 'user1',
              channelImageUrl: 'https://nng-phinf.pstatic.net/upload.png?revision=2&type=original',
            },
            { channelId: 'user2', channelImageUrl: 'https://nng-phinf.pstatic.net.evil.test/upload.png' },
            { channelId: 'user3', channelImageUrl: 'https://nng-phinf.pstatic.net:443/upload.png' },
          ],
        },
      });
    return url.searchParams.get('type') === 'f120_120'
      ? new Response(png)
      : new Response('oversized', { headers: { 'content-length': '3894029' } });
  });
  const result = [];
  await getProfilePhotos('chzzk', ['user1', 'user2', 'user3'], env, connection(), (...args) => result.push(args));
  assert.deepEqual(result, [['user1', `data:image/png;base64,${png.toString('base64')}`]]);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].url.searchParams.get('type'), 'w160');
  const { url, init } = requests[2];
  assert.equal(url.href, 'https://nng-phinf.pstatic.net/upload.png?revision=2&type=f120_120');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers, undefined);
});

test('CHZZK never falls back to the original after missing or invalid thumbnails', async (t) => {
  const large = Buffer.from(png);
  large.writeUInt32BE(1025, 16);
  const requests = mock(t, (url) => {
    if (url.hostname === 'openapi.chzzk.naver.com')
      return Response.json({
        content: {
          data: ['small', 'unsafe', 'excess'].map((channelId) => ({
            channelId,
            channelImageUrl: `https://nng-phinf.pstatic.net/${channelId}`,
          })),
        },
      });
    if (url.searchParams.has('type'))
      return new Response(url.pathname === '/small' ? 'unavailable' : large, {
        status: url.pathname === '/small' ? 404 : 200,
      });
    if (url.pathname === '/small') return new Response(jpeg);
    return new Response(url.pathname === '/unsafe' ? '<svg/>' : new Uint8Array(65537));
  });
  const result = [];
  await getProfilePhotos('chzzk', ['small', 'unsafe', 'excess'], env, connection(), (id) => result.push(id));
  assert.deepEqual(result, []);
  assert.ok(requests.slice(1).every(({ url }) => url.searchParams.has('type')));
  assert.equal(requests.length, 7);
});

test('host-only originals accept large raster images without relaxing the room limits', async (t) => {
  const { originalResponse } = loadTypeScriptModule('src/broadcast/server/profilePhotos.ts');
  const { encodeProviderAvatar, MAX_ORIGINAL_BYTES } = loadTypeScriptModule('src/roomAvatar.ts');
  const large = Buffer.alloc(100000);
  png.copy(large);
  large.writeUInt32BE(2048, 16);
  large.writeUInt32BE(2048, 20);
  const oversized = Buffer.from(large);
  oversized.writeUInt32BE(4097, 20);
  const bodies = [
    new Response(large),
    new Response(oversized),
    new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    new Response(png, { headers: { 'Content-Length': String(MAX_ORIGINAL_BYTES + 1) } }),
    new Response(png, { headers: { 'Content-Length': '1' } }),
    new Response(new Uint8Array(MAX_ORIGINAL_BYTES + 1)),
  ];
  mock(t, (_url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    return bodies.shift();
  });
  const get = () => originalResponse('https://nng-phinf.pstatic.net/photo.png', connection().signal);
  assert.equal(encodeProviderAvatar(large), null);
  assert.equal((await get()).status, 200);
  while (bodies.length) assert.equal((await get()).status, 404);
});

test('100 participants sharing one Twitch image issue one thumbnail request and no original requests', async (t) => {
  const ids = Array.from({ length: 100 }, (_, i) => String(i + 1));
  const requests = mock(t, (url) =>
    url.host === 'api.twitch.tv'
      ? Response.json({
          data: ids.map((id) => ({
            id,
            profile_image_url: 'https://static-cdn.jtvnw.net/default-profile_image-300x300.png',
          })),
        })
      : new Response(png)
  );
  const found = new Set();
  await getProfilePhotos('twitch', ids, {}, connection(), (id) => found.add(id));
  assert.equal(found.size, 100);
  assert.deepEqual(
    requests.slice(1).map((r) => r.url.pathname),
    ['/default-profile_image-70x70.png']
  );
});

test('SOOP only downloads the small CDN variant and remembers the original for the authorized winner', async (t) => {
  const requests = mock(t, () => new Response(png));
  const originals = [];
  const results = [];
  await getProfilePhotos(
    'soop',
    ['viewer', '../unsafe', 'bad?name', 'viewer'],
    {},
    connection(),
    (id) => results.push(id),
    (_id, url) => originals.push(url)
  );
  assert.deepEqual(results, ['viewer']);
  assert.deepEqual(originals, ['https://stimg.sooplive.com/LOGO/vi/viewer/viewer.webp']);
  assert.deepEqual(
    requests.map((r) => r.url.href),
    ['https://stimg.sooplive.com/LOGO/vi/viewer/m/viewer.webp']
  );
  assert.equal(requests[0].init.credentials, 'omit');
  assert.equal(requests[0].init.redirect, 'error');
});
