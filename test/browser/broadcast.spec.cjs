const { test, expect } = require('@playwright/test');

async function createHost(page) {
  await page.goto('/');
  await expect(page.locator('#in_names')).toBeVisible();
  const toggle = page.locator('.btn-toggle-settings');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await page.locator('#settings-tabs-tab-sharing').click();
  await page.locator('#chkSharedRoom').click();
  await expect(page.locator('.broadcast-open')).toBeVisible();
  return page.locator('.shared-room-code').innerText();
}

// Real host, room WebSocket, Worker authorize route, redirect page and replay.
// Only the external providers and code-to-token exchange are simulated.
async function fakeLogins(context, baseURL) {
  const clients = { 'id.twitch.tv': 'twitch', 'chzzk.naver.com': 'chzzk', 'openapi.sooplive.com': 'soop' };
  const exchanges = [];
  await context.route(
    /^https:\/\/(id\.twitch\.tv\/oauth2\/authorize|chzzk\.naver\.com\/account-interlock|openapi\.sooplive\.com\/auth\/code)\?/,
    (route) => {
      const url = new URL(route.request().url());
      const provider = clients[url.host];
      const callback = new URL(`/api/broadcast/${provider}/callback`, baseURL);
      callback.searchParams.set('code', `${provider}-code`);
      if (provider !== 'soop') callback.searchParams.set('state', url.searchParams.get('state'));
      return route.fulfill({
        contentType: 'text/html',
        body: `<script>location.replace(${JSON.stringify(callback.href)})</script>`,
      });
    }
  );
  await context.route('**/broadcast/*/exchange', (route) => {
    const request = route.request();
    const provider = request.url().split('/').at(-2);
    const { code, state } = request.postDataJSON();
    exchanges.push([provider, code, !!state]);
    return route.fulfill({ json: { clientId: `${provider}Example`, accessToken: `test-access-${provider}` } });
  });
  return exchanges;
}

async function addOverlay(page) {
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = async (url, init) => {
      if (!String(url).endsWith('/broadcast/toonation/listen')) return fetch(url, init);
      if (!init.headers.Authorization || JSON.parse(init.body).url !== 'https://toon.at/widget/alertbox/fixture-key')
        return new Response(null, { status: 403 });
      return new Response(
        new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            window.alertFrame = (event) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
            window.alertFrame({ type: 'ready' });
          },
          cancel() {
            window.alertFrame = null;
          },
        })
      );
    };
  });
}

async function link(page, provider) {
  const dialog = page.locator('dialog.broadcast');
  await dialog.locator(`[data-provider=${provider}]`).click();
  await dialog.locator('.broadcast-gifts input[type=checkbox]').check();
  if (provider === 'toonation')
    await dialog.locator('input[type=password]').fill('https://toon.at/widget/alertbox/fixture-key');
  await dialog.locator('.broadcast-connect').click();
  await expect(dialog.locator('output')).toHaveText('연결됨');
}

async function gift(page, id, name, amount) {
  await page.evaluate(
    ({ id, name, amount }) => {
      window.alertFrame({ type: 'donation', userId: `private-${name}`, eventId: id, displayName: name, amount });
    },
    { id, name, amount }
  );
}

async function delayPreparation(page) {
  await page.evaluate(() => {
    const game = window.roulette;
    const prepare = game.prepareRoundForSharedStart.bind(game);
    game.prepareRoundForSharedStart = async () => {
      game.prepareRoundForSharedStart = prepare;
      await new Promise((resolve) => {
        window.continuePreparation = resolve;
      });
      return prepare();
    };
  });
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => typeof window.continuePreparation === 'function');
}

test('account logins and an alert URL feed one multiplayer roster without leaking credentials', async ({
  context,
  page,
  baseURL,
}) => {
  const exchanges = await fakeLogins(context, baseURL);
  await addOverlay(page);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let twitch, chzzk;
  await page.route('https://id.twitch.tv/oauth2/validate', (route) =>
    route.fulfill({
      json: {
        client_id: 'twitchExample',
        user_id: '230',
        expires_in: 3600,
        scopes: ['user:read:chat', 'bits:read'],
      },
    })
  );
  await page.route('https://api.twitch.tv/helix/eventsub/subscriptions', (route) =>
    route.fulfill({ status: 202, json: { data: [] } })
  );
  await page.routeWebSocket('wss://eventsub.wss.twitch.tv/ws', (socket) => {
    twitch = socket;
    socket.send(
      JSON.stringify({
        metadata: { message_type: 'session_welcome' },
        payload: { session: { id: 'session-1', keepalive_timeout_seconds: 120 } },
      })
    );
  });
  await page.route('**/broadcast/chzzk/session', (route) =>
    route.fulfill({ json: { url: 'https://ssio08.nchat.naver.com:443?auth=mock' } })
  );
  const packet = (name, data) => `42${JSON.stringify([name, JSON.stringify(data)])}`;
  await page.routeWebSocket('wss://ssio08.nchat.naver.com/**', (socket) => {
    chzzk = socket;
    chzzk.send(`0${JSON.stringify({ sid: 's-2', pingInterval: 30000, pingTimeout: 25000 })}`);
    chzzk.send('40');
    chzzk.send(packet('SYSTEM', { type: 'connected', data: { sessionKey: 'example' } }));
    chzzk.onMessage((text) => {
      if (text === '2') chzzk.send('3');
    });
  });
  await page.route('**/broadcast/chzzk/subscribe', (route) => {
    const eventType = route.request().postDataJSON().event.toUpperCase();
    chzzk.send(packet('SYSTEM', { type: 'subscribed', data: { eventType, channelId: 'owner' } }));
    return route.fulfill({ status: 204 });
  });
  await page.route('https://static.sooplive.com/build/chat-sdk/sooplive-chat-sdk.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.SOOP={ChatSDK:class {
      setAuth(token){if(token!=='test-access-soop') throw Error('bad token');}
      handleError(){} handleChatClosed(){} handleMessageReceived(handler){this.emit=handler;}
      connect(){this.emit('LOGIN',{});this.emit('MESSAGE',{userId:'s1',userNickname:'Sun',message:'!join'});
        this.emit('BALLOON_GIFTED',{userId:'s1',userNickname:'Sun',count:20});}
    }};`,
    })
  );
  const frames = [];
  page.on('websocket', (ws) => {
    if (ws.url().includes('/api/rooms/')) ws.on('framesent', (e) => frames.push(e.payload));
  });
  await createHost(page);
  await page.locator('.broadcast-open').click();
  for (const id of ['twitch', 'chzzk', 'soop', 'toonation']) await link(page, id);
  expect(exchanges).toEqual(['twitch', 'chzzk', 'soop'].map((id) => [id, `${id}-code`, true]));
  await page.locator('.broadcast-x').click();
  await page.locator('#settings-tabs-tab-general').click();
  function send(type, msg, event) {
    const condition = { user_id: '230', broadcaster_user_id: '230' };
    twitch.send(
      JSON.stringify({
        metadata: { message_type: 'notification', message_id: msg },
        payload: { subscription: { type, version: '1', condition }, event: { broadcaster_user_id: '230', ...event } },
      })
    );
  }
  send('channel.chat.message', 'm1', {
    message_id: 't-chat',
    chatter_user_id: 'acct',
    chatter_user_name: 'June',
    message: { text: '!참가' },
  });
  send('channel.chat.message', 'm2', {
    message_id: 't-ignore',
    chatter_user_id: 'ignore',
    chatter_user_name: 'Ignore',
    message: { text: '!참가 다른사람' },
  });
  const cheer = { is_anonymous: false, user_id: 'acct', user_name: 'June', bits: 300 };
  send('channel.cheer', 't-gift', cheer);
  send('channel.cheer', 't-gift', cheer);
  chzzk.send(
    packet('CHAT', { channelId: 'owner', senderChannelId: 'c-id', profile: { nickname: 'June' }, content: '/join' })
  );
  chzzk.send(
    packet('DONATION', { channelId: 'owner', donatorChannelId: 'c-id', donatorNickname: 'June', payAmount: '2200' })
  );
  await gift(page, 'private-1', 'Moon', 4200);
  await gift(page, 'private-1', 'Moon', 4200);
  await expect.poll(() => page.evaluate(() => roulette.getCount())).toBe(14);
  const names = (await page.locator('#in_names').inputValue()).split('\n');
  expect(names).toContain('Moon*4');
  expect(names).toContain('Sun*3');
  expect(names.filter((name) => name.startsWith('June'))).toHaveLength(2);
  expect(names).toHaveLength(4);
  expect(frames.join('')).toContain('host.entries');
  expect(frames.join('')).not.toMatch(/test-access|fixture-key|private-|!참가|"amount"|t-gift|Bearer/);
  const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(saved).not.toMatch(/test-access|fixture-key|private-|!참가|"amount"|t-gift|Bearer/);
  await page.locator('#settings-tabs-tab-sharing').click();
  await expect(page.locator('.broadcast-count')).toHaveText('4');
  await page.locator('#chkSharedRoom').click();
  await page.waitForFunction(() => window.alertFrame === null);
  expect(errors).toEqual([]);
});

test('a blocked, mismatched or cancelled OAuth login never exchanges a code or stalls the room', async ({
  page,
  context,
  baseURL,
}) => {
  let accepted = 0;
  let waiting = false;
  await context.route('https://id.twitch.tv/oauth2/authorize**', (route) => {
    if (waiting) return route.fulfill({ contentType: 'text/html', body: 'Waiting for user' });
    const url = new URL('/api/broadcast/twitch/callback?state=wrong&code=untrusted', baseURL);
    return route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(url.href)})</script>`,
    });
  });
  await context.route('**/broadcast/twitch/exchange', (route) => {
    accepted++;
    return route.fulfill({ status: 403 });
  });
  await createHost(page);
  await page.locator('.broadcast-open').click();
  const dialog = page.locator('dialog.broadcast');
  await page.evaluate(() => {
    window.realOpen = window.open;
    window.open = () => null;
  });
  await dialog.locator('.broadcast-connect').click();
  await expect(dialog.locator('output')).toContainText('팝업을 허용');
  await page.evaluate(() => {
    window.open = window.realOpen;
  });
  await dialog.locator('.broadcast-connect').click();
  await expect(dialog.locator('output')).toContainText('권한이 없습니다');
  waiting = true;
  const popup = page.waitForEvent('popup');
  await dialog.locator('.broadcast-connect').click();
  const login = await popup;
  await expect(login.locator('body')).toContainText('Waiting for user');
  await dialog.locator('.broadcast-stop').click();
  await expect.poll(() => login.isClosed()).toBe(true);
  await expect(dialog.locator('output')).toHaveText('연결 안 됨');
  expect(accepted).toBe(0);
  await dialog.locator('.broadcast-x').click();
  await expect(page.locator('#round-entry-policy')).toBeEnabled();
});

test('pause closes QR and donation entries for this race, then automatically accepts both again', async ({
  page,
  context,
}) => {
  await addOverlay(page);
  const code = await createHost(page);
  await page.locator('#round-entry-policy').selectOption('pause');
  await expect(page.locator('.settings-sharing-help').first()).toContainText('종료');
  await page.locator('.broadcast-open').click();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await gift(page, 'one', 'Runner', 2000);
  await expect(page.locator('#in_names')).toHaveValue('Runner*2');
  await delayPreparation(page);
  await expect(page.locator('.shared-room-paused')).toBeVisible();
  await gift(page, 'paused', 'Not admitted', 4000);
  const guest = await context.newPage();
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('QR');
  await guest.locator('button[type=submit]').click();
  await expect(guest.locator('.participant-start-error')).toContainText('경기가 끝나면');
  await page.evaluate(() => window.continuePreparation());
  await page.waitForFunction(() => roulette.roundState === 'running');
  await gift(page, 'still-paused', 'Not admitted', 4000);
  expect(await page.evaluate(() => roulette.exportReplay().participants)).toEqual(['Runner*2']);
  await page.evaluate(() => roulette.setSpeed(8));
  await expect(page.locator('.shared-room-code')).toBeVisible({ timeout: 45000 });
  await guest.locator('button[type=submit]').click();
  await expect(guest.locator('.shared-room-guest')).toBeVisible();
  await gift(page, 'two', 'Runner', 3000);
  await expect(page.locator('#in_names')).toHaveValue('Runner*5\nQR');
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => roulette.roundState === 'running');
  await guest.waitForFunction(() => roulette.roundState === 'running');
  const previous = await page.evaluate(() => roulette.exportReplay().participants);
  expect(previous).toEqual(['Runner*5', 'QR']);
  expect(await guest.evaluate(() => roulette.exportReplay().participants)).toEqual(previous);
});

test('the next-round option freezes the current replay and accepts new QR viewers and extra donations', async ({
  page,
  context,
}) => {
  await addOverlay(page);
  const code = await createHost(page);
  await expect(page.locator('#round-entry-policy')).toHaveValue('next');
  await page.locator('.broadcast-open').click();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await gift(page, 'first', 'Runner', 2000);
  await expect(page.locator('#in_names')).toHaveValue('Runner*2');
  await delayPreparation(page);
  const guest = await context.newPage();
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('Late QR');
  await guest.locator('button[type=submit]').click();
  await expect(guest.locator('.shared-room-guest')).toBeVisible();
  await gift(page, 'bonus', 'Runner', 3000);
  await page.evaluate(() => window.continuePreparation());
  await page.waitForFunction(() => roulette.roundState === 'running');
  await guest.waitForFunction(() => roulette.roundState === 'running');
  await gift(page, 'second', 'Late donor', 2500);
  for (const client of [page, guest])
    expect(await client.evaluate(() => roulette.exportReplay().participants)).toEqual(['Runner*2']);
  await page.evaluate(() => roulette.setSpeed(8));
  await expect(page.locator('#in_names')).toHaveValue('Runner*5\nLate QR\nLate donor*2', { timeout: 45000 });
  await page.locator('#btnStart').click();
  for (const client of [page, guest]) {
    await client.waitForFunction(() => roulette.roundState === 'running' && roulette.getCount() === 8);
    expect(await client.evaluate(() => roulette.exportReplay().participants)).toEqual([
      'Runner*5',
      'Late QR',
      'Late donor*2',
    ]);
  }
});

test('missing app keys leave the overlay usable, and clearing stream entries preserves QR participants', async ({
  page,
  context,
}) => {
  await addOverlay(page);
  await page.route('**/api/broadcast/platforms', (route) => route.fulfill({ json: { available: ['toonation'] } }));
  const code = await createHost(page);
  const guest = await context.newPage();
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('QR');
  await guest.locator('button[type=submit]').click();
  await expect(page.locator('#in_names')).toHaveValue('QR');
  await page.locator('.broadcast-open').click();
  const dialog = page.locator('dialog.broadcast');
  for (const id of ['twitch', 'chzzk', 'soop']) {
    await dialog.locator(`[data-provider=${id}]`).click();
    await expect(dialog.locator('.broadcast-connect')).toBeDisabled();
    await expect(dialog.locator('output')).toHaveText('방송 앱 설정 필요');
    await dialog.locator('summary').click();
    await expect(dialog.locator('.broadcast-setup')).toContainText(`/api/broadcast/${id}/callback`);
  }
  await link(page, 'toonation');
  await gift(page, 'first', 'Runner', 2500);
  await expect(page.locator('#in_names')).toHaveValue('QR\nRunner*2');
  await dialog.locator('.broadcast-reset').click();
  await gift(page, 'queued', 'Other', 1000);
  await dialog.locator('.broadcast-reset').click();
  await expect(page.locator('#in_names')).toHaveValue('QR');
  await gift(page, 'first', 'Runner', 2500);
  await gift(page, 'fresh', 'After', 1900);
  await expect(page.locator('#in_names')).toHaveValue('QR\nAfter');
  await dialog.locator('.broadcast-stop').click();
  await page.waitForFunction(() => window.alertFrame === null);
});

test('editing a live donation unit keeps the previous rule until commit and never disconnects on Enter', async ({
  page,
}) => {
  await addOverlay(page);
  await createHost(page);
  await page.locator('.broadcast-open').click();
  await link(page, 'toonation');
  const [unit, cap] = await page.locator('.broadcast-numbers input').all();
  await unit.fill('');
  await unit.pressSequentially('2');
  await gift(page, 'first', 'One', 2200);
  await expect(page.locator('#in_names')).toHaveValue('One*2');
  await unit.pressSequentially('000');
  await unit.press('Enter');
  await expect(page.locator('.broadcast-connection output')).toHaveText('연결됨');
  await cap.fill('4');
  await cap.press('Enter');
  await gift(page, 'second', 'One', 9000);
  await expect(page.locator('#in_names')).toHaveValue('One*4');
  await expect(page.locator('.broadcast-warning')).toBeVisible();
  await gift(page, 'third', 'Two', 2400);
  await expect(page.locator('#in_names')).toHaveValue('One*4\nTwo');
  await unit.fill('0');
  await unit.press('Enter');
  await expect(unit).toHaveValue('2000');
});
