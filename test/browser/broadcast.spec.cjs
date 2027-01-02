const { test, expect } = require('@playwright/test');
const events = require('../worker/frames.cjs');

function platformNames(lang) {
  return lang === 'ko' ? ['치지직', '트위치', '투네이션'] : ['CHZZK', 'Twitch', 'Toonation'];
}

function platformTabNames(lang) {
  const names = platformNames(lang);
  return [names[0], names[1], lang === 'ko' ? '숲' : 'SOOP', names[2]];
}

async function openSettings(page) {
  await page.goto('/');
  await expandSettings(page);
}

async function expandSettings(page) {
  await expect(page.locator('#in_names, .participant-roster')).toBeVisible();
  const toggle = page.locator('.btn-toggle-settings');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
}

function rosterNames(page) {
  return page.locator('.participant-roster .roster-row').evaluateAll((rows) =>
    rows.map((row) => {
      const name = row.querySelector('.roster-name').textContent;
      const count = Number(row.querySelector('.roster-tools input')?.value ?? 1);
      return count > 1 ? `${name}*${count}` : name;
    })
  );
}

async function expectRoster(page, expected, options) {
  await expect(page.locator('.left .participant-roster')).toHaveCount(1);
  await expect(page.locator('#in_names')).toHaveCount(0);
  await expect.poll(() => rosterNames(page), options).toEqual(expected ? expected.split('\n') : []);
}

async function selectLanguage(page, language) {
  await page.locator('#settings-tabs-tab-environment').click();
  await page.locator('#sltLanguage').selectOption(language);
  await page.locator('#settings-tabs-tab-broadcast').click();
}

async function setSharing(page, enabled) {
  await page.locator('#settings-tabs-tab-sharing').click();
  await page.locator('#chkSharedRoom').setChecked(enabled);
}

async function setBroadcast(page, enabled) {
  await page.locator('#settings-tabs-tab-broadcast').click();
  await page.locator('#chkBroadcast').setChecked(enabled);
  if (enabled) await expect(page.locator('.broadcast-open')).toBeVisible();
}

async function createHost(page) {
  await openSettings(page);
  await setSharing(page, true);
  const code = await page.locator('.shared-room-code').innerText();
  await setBroadcast(page, true);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await page.locator('.broadcast-x').click();
  await expect(page.locator('dialog.broadcast')).toHaveCount(0);
  return code;
}

// Real host, room WebSocket, Worker authorize route, redirect page and replay.
// Only the external consent pages are intercepted in the user browser.
async function fakeLogins(context, baseURL) {
  const clients = { 'id.twitch.tv': 'twitch', 'chzzk.naver.com': 'chzzk', 'openapi.sooplive.com': 'soop' };

  await context.route(
    /^https:\/\/(id\.twitch\.tv\/oauth2\/authorize|chzzk\.naver\.com\/account-interlock|openapi\.sooplive\.com\/auth\/code)\?/,
    (route) => {
      const url = new URL(route.request().url());
      const provider = clients[url.host];
      const callback = new URL(`/api/broadcast/${provider}/callback`, baseURL);
      callback.searchParams.set('code', `${provider}-code`);
      callback.searchParams.set('state', url.searchParams.get('state'));
      return route.fulfill({
        contentType: 'text/html',
        body: `<script>location.replace(${JSON.stringify(callback.href)})</script>`,
      });
    }
  );
}

async function provider(page, source, frames) {
  const response = await page.request.post('/api/__fixture__/events', { data: source ? { source, frames } : {} });
  expect(response.ok()).toBe(true);
  if (!source) return response.json();
}

async function link(page, provider) {
  const dialog = page.locator('dialog.broadcast');
  await dialog.locator(`[data-provider=${provider}]`).click();
  if (provider === 'toonation') await dialog.locator('input[type=password]').fill(events.overlay);
  await dialog.locator('.broadcast-connect').click();
  await expect(dialog.locator('output')).toHaveText('연결됨');
  await dialog.getByRole('button', { name: '금액당', exact: true }).click();
}

async function gift(page, id, name, amount) {
  await provider(page, 'toonation', [events.gift(id, name, amount)]);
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

test('sharing and broadcasting can be enabled independently and switched in the same room', async ({
  page,
  context,
}) => {
  const creations = [];
  const sockets = [];
  const controls = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname === '/api/rooms') creations.push(url.searchParams.get('mode'));
  });
  page.on('websocket', (socket) => {
    sockets.push(socket);
    socket.on('framesent', (event) => controls.push(JSON.parse(event.payload)));
  });
  await openSettings(page);
  await page.locator('#in_names').fill('Local');
  await setBroadcast(page, true);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await page.locator('.broadcast-x').click();
  await page.locator('#settings-tabs-tab-general').click();
  await page.locator('#settings-tabs-tab-broadcast').click();
  await expect(page.locator('dialog.broadcast')).toHaveCount(0);
  await expect(page.locator('.shared-room-host, .shared-room-code, .settings-sharing-actions a')).toHaveCount(0);
  await expect(page.locator('#round-entry-policy')).toBeEnabled();
  expect(creations).toEqual(['broadcast']);
  await page.reload();
  await expandSettings(page);
  await page.locator('#settings-tabs-tab-broadcast').click();
  await expect(page.locator('#chkBroadcast')).not.toBeChecked();
  await setBroadcast(page, true);
  await expect(page.locator('.broadcast-open')).toBeVisible();
  await expect(page.locator('.shared-room-host, .shared-room-code')).toHaveCount(0);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await gift(page, 'mode-first', 'Runner', 2000);
  await expectRoster(page, 'Runner*2');
  const roomSocket = sockets.at(-1);
  const socketCount = sockets.length;
  await setSharing(page, true);
  const code = await page.locator('.shared-room-code').innerText();
  await expect.poll(() => controls.some((message) => message.type === 'host.roster')).toBe(true);
  expect(sockets).toHaveLength(socketCount);
  expect(roomSocket.isClosed()).toBe(false);
  await expect(page.locator('#round-entry-policy')).toBeEnabled();
  await expect(page.locator('.settings-sharing-actions a')).toHaveAttribute('href', new RegExp(code));
  const guest = await context.newPage();
  let guestSocket;
  guest.on('websocket', (socket) => {
    guestSocket = socket;
  });
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('QR');
  await guest.locator('button[type=submit]').click();
  await expect(guest.locator('.shared-room-guest')).toBeVisible();
  await expectRoster(page, 'Runner*2\nQR');
  const joinedSocket = guestSocket;
  await setSharing(page, false);
  await expect(page.locator('.shared-room-host, .shared-room-code')).toHaveCount(0);
  await expect.poll(() => joinedSocket?.isClosed()).toBe(true);
  await expect(guest.locator('.shared-room-error')).toHaveText('진행자가 공유를 종료했습니다.');
  await expect.poll(async () => (await provider(page)).active).toEqual(['toonation']);
  await setSharing(page, true);
  await setBroadcast(page, false);
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
  await expectRoster(page, 'Runner*2\nQR');
  await setSharing(page, false);
  await expect(page.locator('#in_names')).toHaveValue('Local');
  await expect(page.locator('.shared-room-host, .shared-room-code')).toHaveCount(0);
  await setSharing(page, true);
  await expect(page.locator('.shared-room-code')).toBeVisible();
  // The last active mode can park a linked room. It returns to the
  // editable local game, then reactivates the same authenticated tab.
  expect(creations).toEqual(['broadcast']);
  await expect(page.locator('.shared-room-code')).toHaveText(code);
  await expectRoster(page, 'Runner*2\nQR');
  await expect(page.locator('#round-entry-policy')).toBeEnabled();
  await page.locator('#settings-tabs-tab-broadcast').click();
  await expect(page.locator('#chkBroadcast')).not.toBeChecked();
  await expect(page.locator('.broadcast-open')).toHaveCount(0);
});

test('broadcast-only races run without a QR invitation or a sharing session', async ({ page }) => {
  await openSettings(page);
  await setBroadcast(page, true);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await gift(page, 'stream-only', 'Runner', 2000);
  await expectRoster(page, 'Runner*2');
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => roulette.roundState === 'running');
  await expect(page.locator('.shared-room-host, .shared-room-code')).toHaveCount(0);
  expect(await page.evaluate(() => roulette.exportReplay().participants)).toEqual(['Runner*2']);
  await page.evaluate(() => roulette.setSpeed(8));
  await expect(page.locator('#btnStart')).toBeEnabled({ timeout: 45000 });
  const finished = await page.evaluate(() => roulette.getSeed());
  await page.locator('#btnShuffle').click();
  const shuffled = await page.evaluate(() => roulette.getState());
  expect(shuffled.seed).not.toBe(finished);
  expect(shuffled.seedMode).toBe('random');
  expect(shuffled.roundState).toBe('ready');
  expect(await page.evaluate(() => roulette.exportReplay().seed)).toBe(shuffled.seed);
  await expect(page.locator('.shared-room-host, .shared-room-code')).toHaveCount(0);
  await setBroadcast(page, false);
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
});

test('host activity announces only completed connections, new participants and one card per donation', async ({
  page,
  context,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  const room = await createHost(page);
  const feed = page.getByRole('log', { name: '알림' });
  await expect(feed).toBeAttached();
  await page.evaluate(() => {
    window.notices = [];
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) {
          if (node.classList?.contains('room-notification')) window.notices.push([node.dataset.kind, node.textContent]);
        }
    }).observe(document.querySelector('.room-notifications'), { childList: true });
  });
  const history = () => page.evaluate(() => window.notices);
  await page.locator('.broadcast-open').click();
  await link(page, 'twitch');
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await expect.poll(history).toEqual([
    ['connected', '트위치연결 완료'],
    ['connected', '투네이션연결 완료'],
  ]);
  const first = events.gift('gift-notice-1', 'Moon', 4200);
  await provider(page, 'toonation', [first, first]);
  await expectRoster(page, 'Moon*4');
  const card = feed.locator('[data-kind=donation]');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('4,200캐시 후원');
  await expect(card).toContainText('구슬 +4개');
  await expect(card).toHaveCSS('pointer-events', 'none');
  await provider(page, 'twitch', events.twitch);
  await expectRoster(page, 'Moon*4\nJune*4');
  const guest = await context.newPage();
  await guest.goto(`/join?room=${room}`);
  await guest.locator('#participant-display-name').fill('Star');
  await guest.locator('button[type=submit]').click();
  await expect(guest.locator('.shared-room-guest')).toBeVisible();
  await expect(guest.locator('.room-notifications')).toHaveCount(0);
  await page.bringToFront();
  await expect.poll(history).toEqual([
    ['connected', '트위치연결 완료'],
    ['connected', '투네이션연결 완료'],
    ['donation', '투네이션Moon4,200캐시 후원구슬 +4개'],
    ['join', '트위치June참가'],
    ['donation', '트위치June300비트 후원구슬 +3개'],
    ['join', 'QRStar참가'],
  ]);
  await page.locator('#settings-tabs-tab-environment').click();
  const toggle = page.locator('#chkNotifications');
  await toggle.uncheck();
  await expect(feed).toHaveCount(0);
  await gift(page, 'gift-notice-2', 'Quiet', 1000);
  await expectRoster(page, 'Moon*4\nJune*4\nStar\nQuiet');
  await toggle.check();
  await expect(feed).toBeAttached();
  await expect(feed.locator('.room-notification')).toHaveCount(0);
  await gift(page, 'gift-notice-3', 'Moon', 1000);
  await expect(feed.locator('.room-notification')).toHaveText(['투네이션Moon1,000캐시 후원구슬 +1개']);
});

test('activity rises from below, fades on overflow and expires after five seconds', async ({ page }) => {
  await page.setViewportSize({ width: 1365, height: 850 });
  await openSettings(page);
  await setBroadcast(page, true);
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  const feed = page.locator('.room-notifications');
  const cards = feed.locator('.room-notification');
  await expect(cards).toHaveText(['투네이션연결 완료']);
  await page.evaluate(() => {
    window.arrivals = [];
    window.fades = [];
    const region = document.querySelector('.room-notifications');
    region.addEventListener('animationstart', (event) => {
      if (event.animationName !== 'room-arrival') return;
      const animation = event.target.getAnimations().find((a) => a.animationName === event.animationName);
      const first = animation?.effect.getKeyframes()[0].transform;
      if (event.target.querySelector('bdi')?.textContent === 'Seven') window.lastArrival = performance.now();
      window.arrivals.push({ name: event.target.querySelector('bdi')?.textContent, first });
    });
    region.addEventListener('transitionstart', (event) => {
      if (event.propertyName === 'opacity' && event.target.classList.contains('leaving')) {
        if (event.target.querySelector('bdi')?.textContent === 'Seven')
          window.lastLifetime = performance.now() - window.lastArrival;
        window.fades.push(event.target.textContent);
      }
    });
  });
  const names = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'];
  await provider(
    page,
    'toonation',
    names.map((name, i) => events.gift(`burst-${i}`, name, 1000))
  );
  await expect.poll(() => page.evaluate(() => window.arrivals.map((item) => item.name))).toEqual(names);
  await expect(cards).toHaveCount(5);
  await expect(feed.locator('bdi')).toHaveText(names.slice(-5));
  const boxes = await cards.evaluateAll((items) => items.map((card) => card.getBoundingClientRect().bottom));
  expect(boxes).toEqual([...boxes].sort((a, b) => a - b));
  expect(await page.evaluate(() => window.arrivals.every(({ first }) => first && first !== 'none'))).toBe(true);
  await expect.poll(() => page.evaluate(() => window.fades.length)).toBe(3);
  await expect(cards).toHaveCount(0, { timeout: 7500 });
  const lifetime = await page.evaluate(() => window.lastLifetime);
  expect(lifetime).toBeGreaterThan(4400);
  expect(lifetime).toBeLessThan(6500);
  expect(await page.evaluate(() => window.fades.length)).toBe(8);
});

test('settings tabs and the platforms fit on narrow screens in every language', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await createHost(page);
  for (const lang of ['ko', 'en', 'ja']) {
    await selectLanguage(page, lang);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    const tabs = page.locator('.settings-tab-list');
    await expect(tabs.getByRole('tab')).toHaveCount(6);
    for (const width of [751, 320]) {
      await page.setViewportSize({ width, height: 740 });
      expect(
        await tabs.evaluate((list) => list.scrollWidth - list.clientWidth),
        `${lang} ${width}`
      ).toBeLessThanOrEqual(1);
    }
    await page.locator('.broadcast-open').click();
    const sources = page.locator('dialog.broadcast .broadcast-sources button');
    await expect(sources).toHaveText(platformTabNames(lang));
    for (const [index, name] of platformTabNames(lang).entries()) {
      await sources.nth(index).click();
      await expect(page.locator('.broadcast-connection strong')).toHaveText(name);
    }
    const layout = await sources.evaluateAll((buttons) =>
      buttons.map((button) => {
        const box = button.getBoundingClientRect();
        const dot = button.querySelector('.source-dot').getBoundingClientRect();
        return {
          top: box.top,
          fits: button.scrollWidth <= button.clientWidth + 1,
          singleLine: Math.abs(dot.top + dot.height / 2 - (box.top + box.height / 2)) < 5,
        };
      })
    );
    for (const geometry of layout) expect(geometry, lang).toEqual({ top: layout[0].top, fits: true, singleLine: true });
    for (const width of [320, 421, 481, 751]) {
      await page.setViewportSize({ width, height: 740 });
      const overflow = await page
        .locator('dialog.broadcast .broadcast-basis button')
        .evaluateAll((buttons) => Math.max(...buttons.map((button) => button.scrollWidth - button.clientWidth)));
      expect(overflow, `${lang} ${width}`).toBeLessThanOrEqual(1);
    }
    await page.locator('.broadcast-x').click();
    await page.setViewportSize({ width: 320, height: 740 });
  }
  await setBroadcast(page, false);
  await setSharing(page, false);
});

test('opening the QR invitation leaves settings and roster actions accessible on short screens', async ({ page }) => {
  await openSettings(page);
  await setSharing(page, true);
  await page.locator('.shared-room-code').waitFor();
  await page.locator('#settings-tabs-tab-broadcast').click();
  const toggle = page.locator('.shared-room-qr-toggle');
  for (const [width, height] of [
    [320, 568],
    [360, 640],
    [568, 320],
    [740, 420],
    [751, 420],
  ]) {
    await page.setViewportSize({ width, height });
    await expandSettings(page);
    if (width === 320) {
      // Both projects start on a tall or wide viewport. Wait for the
      // matchMedia change to collapse the invite before toggling it.
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await toggle.click();
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.shared-room-qr-wrap img')).toBeVisible();
    const layout = await page.evaluate(() => {
      const bounds = (selector) => document.querySelector(selector).getBoundingClientRect();
      const panel = bounds('#settings');
      const invite = bounds('.shared-room-host');
      const start = bounds('#btnStart');
      const tabs = bounds('.settings-tab-panel');
      return {
        separate: panel.right <= invite.left || panel.top >= invite.bottom,
        fits: start.bottom <= panel.bottom && start.right <= panel.right && panel.top >= 0,
        usable: tabs.height >= 40 && bounds('.roster-list').height >= 40,
      };
    });
    expect(layout, `${width}×${height}`).toEqual({ separate: true, fits: true, usable: true });
  }
});

test('entry settings stay shared across tabs and use the capabilities of all live platforms', async ({ page }) => {
  await openSettings(page);
  await setBroadcast(page, true);
  const dialog = page.locator('dialog.broadcast');
  const chat = dialog.locator('#broadcast-chat');
  const donation = dialog.locator('#broadcast-donation');
  const commands = dialog.locator('#broadcast-commands');
  const perGift = dialog.getByRole('button', { name: '후원당', exact: true });
  const byAmount = dialog.getByRole('button', { name: '금액당', exact: true });
  const step = dialog.locator('#broadcast-step');
  const cap = dialog.locator('#broadcast-cap');
  const overlay = dialog.locator('input[type=password]');
  for (const id of ['chzzk', 'twitch', 'soop', 'toonation']) {
    const tab = dialog.locator(`[data-provider=${id}]`);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    for (const field of [chat, donation, commands, perGift, byAmount, step, cap]) {
      await expect(field).toBeVisible();
      await expect(field).toBeDisabled();
    }
    await expect(chat).not.toBeChecked();
    await expect(donation).not.toBeChecked();
    await expect(commands).toHaveValue('!참가, !참여, !join');
    if (id !== 'toonation') await tab.press('ArrowRight');
  }

  await expect(overlay).toBeEnabled();
  await overlay.fill(events.overlay);
  await dialog.locator('.broadcast-connect').click();
  await expect(dialog.locator('output')).toHaveText('연결됨');
  await expect(overlay).toHaveCount(0);
  await expect(chat).toBeVisible();
  await expect(chat).toBeDisabled();
  await expect(commands).toBeDisabled();
  await expect(donation).toBeChecked();
  await expect(perGift).toHaveAttribute('aria-pressed', 'true');
  await expect(step).toBeDisabled();
  await expect(cap).toBeEnabled();
  await gift(page, 'single-1', 'Guest', 4500);
  await expectRoster(page, 'Guest');

  await byAmount.click();
  await step.fill('2000');
  await step.press('Enter');
  await donation.uncheck();
  for (const field of [perGift, byAmount, step, cap]) {
    await expect(field).toBeVisible();
    await expect(field).toBeDisabled();
  }
  await expect(dialog.locator('output')).toHaveText('연결됨');
  await gift(page, 'muted-1', 'Ignored', 4500);
  await dialog.locator('[data-provider=twitch]').click();
  await expect(donation).toBeEnabled();
  await expect(donation).not.toBeChecked();
  await expect(step).toHaveValue('2000');
  await dialog.locator('[data-provider=toonation]').click();
  await expect(donation).not.toBeChecked();
  await donation.check();
  await expect(byAmount).toHaveAttribute('aria-pressed', 'true');
  await expect(step).toHaveValue('2000');
  await gift(page, 'amount-1', 'Guest', 4500);
  await expectRoster(page, 'Guest*3');
  await dialog.locator('.broadcast-stop').click();
  await expect(overlay).toHaveValue('');
  await expect(donation).toBeDisabled();
  await expect(donation).not.toBeChecked();
});

test('changing live chat and donation switches filters independent events without another login', async ({
  context,
  page,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  await setBroadcast(page, true);
  await link(page, 'twitch');
  const linked = await provider(page);
  const dialog = page.locator('dialog.broadcast');
  const chat = dialog.locator('#broadcast-chat');
  const donation = dialog.locator('#broadcast-donation');
  const commands = dialog.locator('#broadcast-commands');
  await expect(chat).toBeChecked();
  await expect(donation).toBeChecked();
  await commands.fill('');
  await expect(commands).toHaveAttribute('aria-invalid', 'true');
  await commands.fill('!join');
  await chat.uncheck();
  await expect(commands).toBeDisabled();
  await expect(dialog.locator('#broadcast-step')).toBeEnabled();
  await provider(page, 'twitch', [events.twitch[0].replace('!참가', '!join'), events.twitch[2]]);
  await expectRoster(page, 'June*3');

  await donation.uncheck();
  await expect(dialog.locator('output')).toHaveText('연결됨');
  await chat.check();
  await expect(commands).toHaveValue('!join');
  await expect(dialog.locator('#broadcast-step')).toBeDisabled();
  await provider(page, 'twitch', [
    events.twitch[0].replace('!참가', '!JOIN').replace('private-t-chat', 'new-chat').replace('"m1"', '"m3"'),
    events.twitch[2].replace('private-t-gift', 'new-gift'),
  ]);
  await expectRoster(page, 'June*4');
  await expect(dialog.locator('output')).toHaveText('연결됨');
  const current = await provider(page);
  expect(current.exchanges).toBe(linked.exchanges);
  expect(current.active).toEqual(['twitch']);
  await dialog.locator('.broadcast-stop').click();
  await expect(chat).toBeDisabled();
  await expect(donation).toBeDisabled();
});

test('provider disconnects pulse the affected badge and resume without repeating donations or login', async ({
  page,
  context,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  await setBroadcast(page, true);
  const sources = ['chzzk', 'twitch', 'toonation'];
  for (const source of sources) await link(page, source);
  await page.locator('.broadcast-x').click();
  const linked = await provider(page);
  await gift(page, 'first', 'Moon', 4200);
  await expectRoster(page, 'Moon*4');

  // Record the short retry window within the page, independently of test-runner scheduling.
  await page.locator('.broadcast-open').evaluate((button) => {
    window.retries = [];
    const changes = new MutationObserver(() => {
      const pending = button.querySelectorAll('.broadcast-platform[aria-busy=true]');
      for (const badge of pending) {
        if (getComputedStyle(badge).animationName !== 'none') {
          window.retries.push([badge.textContent, badge.title, pending.length]);
        }
      }
    });
    changes.observe(button, { attributes: true, subtree: true, childList: true });
  });
  const live = page.locator('.broadcast-open .broadcast-platform[aria-busy=false]');
  for (const [index, source] of sources.entries()) {
    const response = await page.request.post('/api/__fixture__/events', { data: { source, disconnect: true } });
    expect(response.ok()).toBe(true);
    await expect
      .poll(() => page.evaluate(() => window.retries))
      .toContainEqual([platformNames('ko')[index], '다시 연결하는 중…', 1]);
    await expect(live).toHaveText(platformNames('ko'));
    await expect(live.nth(index)).toHaveCSS('animation-name', 'none');
  }
  const resumed = await provider(page);
  expect(resumed.active).toEqual(linked.active);
  expect(resumed.exchanges).toBe(linked.exchanges);
  await gift(page, 'first', 'Moon', 4200);
  await gift(page, 'second', 'Moon', 1200);
  await expectRoster(page, 'Moon*5');
  await provider(page, 'twitch', events.twitch);
  await provider(page, 'chzzk', events.chzzk);
  await expect.poll(() => page.evaluate(() => window.roulette.getCount())).toBe(12);
  await setBroadcast(page, false);
});

test('account logins and an alert URL feed one multiplayer roster without leaking credentials', async ({
  context,
  page,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  const errors = [];
  const sockets = [];
  const sent = [];
  const received = [];
  const requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (req) => requests.push(req.url()));
  page.on('websocket', (socket) => {
    sockets.push(socket.url());
    socket.on('framesent', (ev) => sent.push(ev.payload));
    socket.on('framereceived', (ev) => received.push(ev.payload));
  });
  const code = await createHost(page);
  const baseline = await provider(page);
  await page.locator('.broadcast-open').click();
  const sources = page.locator('dialog.broadcast .broadcast-sources button');
  expect(await sources.evaluateAll((buttons) => buttons.map((b) => b.dataset.provider))).toEqual([
    'chzzk',
    'twitch',
    'soop',
    'toonation',
  ]);
  await expect(page.locator('dialog.broadcast')).not.toContainText(/아프리카|Browser Run/i);
  for (const id of ['twitch', 'chzzk', 'toonation']) await link(page, id);
  await expect(page.locator('dialog.broadcast input[type=password]')).toHaveCount(0);
  const linked = await provider(page);
  expect(linked.active).toEqual(['chzzk', 'toonation', 'twitch']);
  expect(linked.exchanges - baseline.exchanges).toBe(2);
  await page.locator('.broadcast-x').click();
  await page.locator('#settings-tabs-tab-general').click();
  await provider(page, 'twitch', events.twitch);
  await provider(page, 'chzzk', events.chzzk);
  await gift(page, 'private-1', 'Moon', 4200);
  await gift(page, 'private-1', 'Moon', 4200);
  await expect.poll(() => page.evaluate(() => roulette.getCount())).toBe(11);
  const names = await rosterNames(page);
  expect(names).toContain('Moon*4');
  expect(names.filter((name) => name.startsWith('June'))).toHaveLength(2);
  expect(names).toHaveLength(3);
  expect(sockets).toEqual([`${baseURL.replace('http', 'ws')}/api/rooms/${code}/ws`]);
  expect(requests.join(' ')).not.toMatch(
    /\/broadcast\/\w+\/(exchange|refresh|listen|session|subscribe)|twitch\.tv|sooplive\.com|nchat\.naver\.com|toon\.at/
  );
  const controls = sent
    .map((frame) => JSON.parse(frame))
    .filter((m) => m.type === 'host.broadcast' && m.action === 'start');
  expect(controls).toHaveLength(3);
  expect(controls.filter((m) => m.overlay === events.overlay)).toHaveLength(1);
  expect(controls.filter((m) => m.ticket?.length === 43)).toHaveLength(2);
  expect(sent.join('')).not.toMatch(/host\.entries|test-access|test-refresh|private-|"amount"|MockSecret|[a-z]+-code"/);
  expect(received.join('')).not.toMatch(
    /test-access|test-refresh|fixture-key|private-|!참가|!참여|!join|Bearer|MockSecret|"ticket"/
  );
  const messages = received.map((frame) => JSON.parse(frame));
  expect(JSON.stringify(messages.filter((m) => m.type !== 'broadcast.activity'))).not.toContain('"amount"');
  const items = messages.filter((m) => m.type === 'broadcast.activity').flatMap((m) => m.items);
  expect(items.filter((item) => item.source === 'toonation')).toEqual([
    { kind: 'donation', source: 'toonation', displayName: 'Moon', amount: 4200, marbles: 4 },
  ]);
  const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(saved).not.toMatch(
    /test-access|test-refresh|fixture-key|private-|!참가|!참여|!join|"amount"|Bearer|MockSecret|"ticket"/
  );
  await page.locator('#settings-tabs-tab-broadcast').click();
  const labels = page.locator('.broadcast-open .broadcast-platform');
  await expect(labels).toHaveText(platformNames('ko'));
  expect(
    await labels.evaluateAll((badges) =>
      badges.map((badge) => {
        const { backgroundColor, color } = getComputedStyle(badge);
        return [backgroundColor, color];
      })
    )
  ).toEqual([
    ['rgb(0, 255, 163)', 'rgb(0, 0, 0)'],
    ['rgb(145, 70, 255)', 'rgb(255, 255, 255)'],
    ['rgb(81, 156, 255)', 'rgb(0, 0, 0)'],
  ]);
  await expect(page.locator('.roster-list')).toHaveCSS('background-color', 'rgb(144, 144, 144)');
  await page.setViewportSize({ width: 320, height: 740 });
  await expandSettings(page);
  for (const lang of ['en', 'ja', 'ko']) {
    await selectLanguage(page, lang);
    const expected = platformNames(lang);
    await expect(labels).toHaveText(expected);
    expect((await page.locator('.roster-source').allTextContents()).sort()).toEqual([...expected].sort());
    const button = page.locator('.broadcast-open');
    await expect(button).not.toContainText(/\d/);
    expect(
      await button.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)
    ).toBe(true);
  }
  await selectLanguage(page, 'en');
  await page.setViewportSize({ width: 751, height: 420 });
  const heading = page.locator('.roster-heading');
  expect(await heading.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.locator('.roster-search-toggle').click();
  const search = page.locator('.roster-search input');
  await expect(search).toBeFocused();
  await search.fill('트위치');
  await expect(page.locator('.roster-row')).toHaveCount(0);
  await selectLanguage(page, 'ko');
  await expect(page.locator('.roster-source')).toHaveText(['트위치']);
  await selectLanguage(page, 'ja');
  await expect(page.locator('.roster-row')).toHaveCount(0);
  await search.fill('twitch');
  await expect(page.locator('.roster-source')).toHaveText(['Twitch']);
  await page.locator('.roster-search-toggle').click();
  await setBroadcast(page, false);
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
  expect(errors).toEqual([]);
});

test('a blocked, mismatched or cancelled OAuth login never exchanges a code or stalls the room', async ({
  page,
  context,
  baseURL,
}) => {
  let waiting = false;
  await context.route('https://id.twitch.tv/oauth2/authorize**', (route) => {
    if (waiting) return route.fulfill({ contentType: 'text/html', body: 'Waiting for user' });
    const url = new URL('/api/broadcast/twitch/callback?state=wrong&code=untrusted', baseURL);
    return route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(url.href)})</script>`,
    });
  });
  const baseline = await provider(page);
  await createHost(page);
  await page.locator('.broadcast-open').click();
  const dialog = page.locator('dialog.broadcast');
  await dialog.locator('[data-provider=twitch]').click();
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
  await expect(page.locator('.broadcast-platform[aria-busy=true]')).toHaveText('트위치');
  await dialog.locator('.broadcast-stop').click();
  await expect(page.locator('.broadcast-platform')).toHaveCount(0);
  await expect.poll(() => login.isClosed()).toBe(true);
  await expect(dialog.locator('output')).toHaveText('연결 안 됨');
  expect((await provider(page)).exchanges).toBe(baseline.exchanges);
  await dialog.locator('.broadcast-x').click();
  await expect(page.locator('#round-entry-policy')).toBeEnabled();
});

test('concurrent tabs cannot overwrite the same provider cookie, and cancel releases the login', async ({
  page,
  context,
  baseURL,
}) => {
  const other = await context.newPage();
  await createHost(page);
  await createHost(other);
  await page.locator('.broadcast-open').click();
  await other.locator('.broadcast-open').click();
  for (const tab of [page, other]) await tab.locator('[data-provider=twitch]').click();
  let wait = true;
  let consents = 0;
  await context.route('https://id.twitch.tv/oauth2/authorize**', (route) => {
    consents++;
    if (wait) return route.fulfill({ contentType: 'text/html', body: 'Pending consent' });
    const target = new URL('/api/broadcast/twitch/callback', baseURL);
    target.searchParams.set('state', new URL(route.request().url()).searchParams.get('state'));
    target.searchParams.set('code', 'twitch-code');
    return route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(target.href)})</script>`,
    });
  });
  const popup = page.waitForEvent('popup');
  await page.locator('.broadcast-connect').click();
  const pending = await popup;
  await expect(pending.locator('body')).toContainText('Pending consent');
  await other.locator('.broadcast-connect').click();
  await expect(other.locator('.broadcast-connection output')).toContainText('다른 탭');
  expect(consents).toBe(1);
  await page.locator('.broadcast-stop').click();
  await expect.poll(() => pending.isClosed()).toBe(true);
  wait = false;
  await other.locator('.broadcast-connect').click();
  await expect(other.locator('.broadcast-connection output')).toHaveText('연결됨');
  expect(consents).toBe(2);
  await other.locator('.broadcast-stop').click();
  await expect.poll(async () => (await provider(other)).active.includes('twitch')).toBe(false);
});

test('pause closes QR and donation entries for this race, then automatically accepts both again', async ({
  page,
  context,
}) => {
  const code = await createHost(page);
  await page.locator('#settings-tabs-tab-sharing').click();
  await page.locator('#round-entry-policy').selectOption('pause');
  await expect(page.locator('#round-entry-policy')).toHaveAccessibleDescription(/종료/);
  await page.locator('#settings-tabs-tab-broadcast').click();
  await page.locator('.broadcast-open').click();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await gift(page, 'one', 'Runner', 2000);
  await expectRoster(page, 'Runner*2');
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
  await expectRoster(page, 'Runner*5\nQR');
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
  const code = await createHost(page);
  await expect(page.locator('#round-entry-policy')).toHaveValue('next');
  await page.locator('.broadcast-open').click();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await gift(page, 'first', 'Runner', 2000);
  await expectRoster(page, 'Runner*2');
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
  await expectRoster(page, 'Runner*5\nLate QR\nLate donor*2', { timeout: 45000 });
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
  await page.route('**/api/broadcast/platforms', (route) => route.fulfill({ json: { available: ['toonation'] } }));
  const code = await createHost(page);
  const guest = await context.newPage();
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('QR');
  await guest.locator('button[type=submit]').click();
  await expectRoster(page, 'QR');
  await page.locator('.broadcast-open').click();
  const dialog = page.locator('dialog.broadcast');
  for (const id of ['twitch', 'chzzk', 'soop']) {
    await dialog.locator(`[data-provider=${id}]`).click();
    await expect(dialog.locator('.broadcast-connect')).toBeDisabled();
    await expect(dialog.locator('output')).toHaveText('방송 앱 설정 필요');
    await dialog.locator('summary').click();
    await expect(dialog.locator('.broadcast-setup')).toContainText(`/api/broadcast/${id}/callback`);
    if (id === 'soop') {
      await expect(dialog.locator('.broadcast-setup')).toContainText('SOOP_CLIENT_SECRET');
      await expect(dialog.locator('#broadcast-ad-balloon')).toBeDisabled();
      await expect(dialog.locator('#broadcast-ad-balloon')).not.toBeChecked();
    }
  }
  await link(page, 'toonation');
  await gift(page, 'first', 'Runner', 2500);
  await expectRoster(page, 'QR\nRunner*2');
  await dialog.locator('.broadcast-reset').click();
  await gift(page, 'queued', 'Other', 1000);
  await dialog.locator('.broadcast-reset').click();
  await expectRoster(page, 'QR');
  await gift(page, 'first', 'Runner', 2500);
  await gift(page, 'fresh', 'After', 1900);
  await expectRoster(page, 'QR\nAfter');
  await dialog.locator('.broadcast-stop').click();
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
});

test('editing a live donation unit keeps the previous rule until commit and never disconnects on Enter', async ({
  page,
}) => {
  await createHost(page);
  await page.locator('.broadcast-open').click();
  await link(page, 'toonation');
  const unit = page.locator('#broadcast-step');
  const cap = page.locator('#broadcast-cap');
  await unit.fill('');
  await unit.pressSequentially('2');
  await gift(page, 'first', 'One', 2200);
  await expectRoster(page, 'One*2');
  await unit.pressSequentially('000');
  await unit.press('Enter');
  await expect(page.locator('.broadcast-connection output')).toHaveText('연결됨');
  await cap.fill('4');
  await cap.press('Enter');
  await gift(page, 'second', 'One', 9000);
  await expectRoster(page, 'One*4');
  await expect(page.locator('.broadcast-warning')).toBeVisible();
  await gift(page, 'third', 'Two', 2400);
  await expectRoster(page, 'One*4\nTwo');
  await unit.fill('0');
  await unit.press('Enter');
  await expect(unit).toHaveValue('2000');
});

test('switching broadcast mode off and on resumes the same login while releasing the local controls', async ({
  page,
  context,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  await page.locator('#in_names').fill('Local');
  await setBroadcast(page, true);
  await expect(page.locator('#btnShuffle')).toBeDisabled();
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await link(page, 'twitch');
  await link(page, 'chzzk');
  await page.locator('.broadcast-x').click();
  const baseline = await provider(page);
  await provider(
    page,
    'twitch',
    events.twitch.map((frame) => frame.replaceAll('private-acct', '72567195'))
  );
  await expectRoster(page, 'June*4');
  await expect.poll(() => page.evaluate(() => !!roulette.roomPhotos.find('June'))).toBe(true);
  const original = await page.evaluate(() => roulette.exportReplay());
  await expect(page.locator('#btnShuffle')).toBeEnabled();
  await page.locator('#btnShuffle').click();
  const shuffled = await page.evaluate(() => roulette.exportReplay());
  expect(shuffled.seed).not.toEqual(original.seed);
  expect(shuffled.participants).toEqual(original.participants);
  expect(JSON.stringify(shuffled)).not.toMatch(/data:image|72567195|private-|static-cdn/);
  await setBroadcast(page, false);
  await expect(page.locator('.paused-broadcast')).toBeVisible();
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
  await expect(page.locator('#in_names')).toHaveValue('Local');
  await expect(page.locator('#in_names')).toBeEditable();
  await page.locator('#in_names').fill('Local2,June');
  await page.locator('#btnShuffle').click();
  expect(await page.evaluate(() => !!roulette.roomPhotos.find('June'))).toBe(false);
  await setBroadcast(page, true);
  await expect(page.locator('.broadcast-platform[aria-busy=false]')).toHaveText(['치지직', '트위치']);
  await expect(page.locator('dialog.broadcast')).toHaveCount(0);
  expect((await provider(page)).exchanges).toBe(baseline.exchanges);
  await expectRoster(page, 'June*4');
  await expect(page.locator('#in_names')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => !!roulette.roomPhotos.find('June'))).toBe(true);
  await provider(page, 'chzzk', events.chzzk);
  await expectRoster(page, 'June*4\nJune (CHZZK)*3');
  await expect.poll(() => page.evaluate(() => !!roulette.roomPhotos.find('June (CHZZK)'))).toBe(true);
  await setSharing(page, true);
  const code = await page.locator('.shared-room-code').innerText();
  await setBroadcast(page, false);
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
  await setBroadcast(page, true);
  await expect(page.locator('.broadcast-platform[aria-busy=false]')).toHaveText(['치지직', '트위치']);
  await expect(page.locator('dialog.broadcast')).toHaveCount(0);
  expect((await provider(page)).exchanges).toBe(baseline.exchanges);
  await expect(page.locator('.shared-room-code')).toHaveText(code);
  await setSharing(page, false);
  await setBroadcast(page, false);
  await expect(page.locator('#in_names')).toHaveValue('Local2\nJune');
  await page.locator('.paused-broadcast button').click();
  await expect(page.locator('.paused-broadcast')).toHaveCount(0);
  await setBroadcast(page, true);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await page.locator('.broadcast-x').click();
  await expect(page.locator('.broadcast-platform')).toHaveCount(0);
  await expectRoster(page, '');
  await setBroadcast(page, false);
});

async function joinWithPhoto(guest) {
  const png = await guest.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 150;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fc1818';
    ctx.fillRect(0, 0, 200, 150);
    return canvas.toDataURL().split(',')[1];
  });
  await guest
    .locator('#participant-photo')
    .setInputFiles({ name: 'red.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await expect(guest.locator('.participant-photo-preview img')).toBeVisible();
  await guest.locator('button[type=submit]').click();
  await expect(guest.locator('.shared-room-guest')).toBeVisible();
}

test('single QR winner receives a separate 512px portrait on both screens', async ({ page, context }) => {
  const code = await createHost(page);
  const guest = await context.newPage();
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('QR');
  await joinWithPhoto(guest);
  await expectRoster(page, 'QR');
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => roulette.roundState === 'running');
  await page.evaluate(() => roulette.setSpeed(8));
  for (const client of [page, guest]) {
    await expect
      .poll(() => client.evaluate(() => roulette.roomPhotos.forWinner('QR')?.width), { timeout: 45000 })
      .toBe(512);
    expect(await client.evaluate(() => roulette.roomPhotos.find('QR').naturalWidth)).toBe(256);
  }
});

test('the broadcast tab edits individual counts, removes viewers and resets either roster without ending the stream', async ({
  page,
  context,
}) => {
  const code = await createHost(page);
  const guest = await context.newPage();
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('QR');
  await page.evaluate(() => {
    const main = roulette._renderer.canvas.getContext('2d');
    const draw = main.drawImage.bind(main);
    window.photoDraws = 0;
    main.drawImage = (image, ...args) => {
      if (image && image === roulette.roomPhotos.find('QR')) window.photoDraws++;
      return draw(image, ...args);
    };
  });
  await joinWithPhoto(guest);
  await expectRoster(page, 'QR');
  for (const client of [page, guest]) {
    await expect
      .poll(() =>
        client.evaluate(() => {
          const image = window.roulette?.roomPhotos.find('QR');
          if (!image || image.naturalWidth !== 256) return false;
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 256;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          const center = ctx.getImageData(128, 128, 1, 1).data;
          return (
            canvas.width === 256 && center[0] > 220 && center[1] < 55 && ctx.getImageData(1, 1, 1, 1).data[3] === 0
          );
        })
      )
      .toBe(true);
    expect(await client.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('data:image');
  }
  await expect.poll(() => page.evaluate(() => window.photoDraws)).toBeGreaterThan(0);
  await page.locator('#show-member-photos').uncheck();
  await expect.poll(() => page.evaluate(() => !!roulette.roomPhotos.find('QR'))).toBe(false);
  await page.locator('#show-member-photos').check();
  await expect.poll(() => page.evaluate(() => !!roulette.roomPhotos.find('QR'))).toBe(true);
  await page.locator('.broadcast-open').click();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await provider(page, 'toonation', [events.gift('a', 'Alex', 2000), events.gift('b', 'Bob', 1000)]);
  await expectRoster(page, 'QR\nAlex*2\nBob');
  const panel = page.locator('.participant-roster');
  const reset = page.locator('.broadcast-reset-actions');
  await expect(panel.locator('.roster-row')).toHaveCount(3);
  await expect(panel.locator('.roster-row').first().locator('.roster-portrait canvas')).toBeVisible();
  await expect(panel.locator('.roster-single')).toHaveText('×1');
  await page.locator('#settings-tabs-tab-general').click();
  await expect(panel).toBeVisible();
  const row = panel.locator('.roster-row').filter({ hasText: 'Alex' });
  await row.getByRole('button', { name: 'Alex 구슬 수 늘리기' }).click();
  await expectRoster(page, 'QR\nAlex*3\nBob');
  await row.getByRole('button', { name: 'Alex 구슬 수 줄이기' }).click();
  await expectRoster(page, 'QR\nAlex*2\nBob');
  await row.getByRole('spinbutton').fill('12');
  await row.getByRole('button', { name: '적용' }).click();
  await expectRoster(page, 'QR\nAlex*12\nBob');
  await gift(page, 'c', 'Alex', 1000);
  await expectRoster(page, 'QR\nAlex*13\nBob');
  await panel.getByRole('button', { name: '참가자 검색' }).click();
  await panel.getByRole('searchbox').fill('Alex');
  await expect(panel.locator('.roster-row')).toHaveCount(1);
  const confirm = page.locator('.roster-confirm').getByRole('button', { name: '확인' });
  await row.locator('.roster-delete').click();
  await panel.getByRole('button', { name: '취소' }).click();
  await panel.getByRole('searchbox').fill('');
  await expectRoster(page, 'QR\nAlex*13\nBob');
  await row.locator('.roster-delete').click();
  await confirm.click();
  await expectRoster(page, 'QR\nBob');
  await page.locator('#settings-tabs-tab-broadcast').click();
  await reset.getByRole('button', { name: '방송 참가자 초기화' }).click();
  await confirm.click();
  await expectRoster(page, 'QR');
  expect(await page.evaluate(() => !!roulette.roomPhotos.find('QR'))).toBe(true);
  await gift(page, 'after-clear', 'Bob', 2000);
  await expectRoster(page, 'QR\nBob*2');
  const seed = await page.evaluate(() => roulette.getSeed());
  await page.locator('#btnShuffle').click();
  expect(await page.evaluate(() => roulette.getSeed())).not.toEqual(seed);
  await expectRoster(page, 'QR\nBob*2');
  expect(await page.evaluate(() => !!roulette.roomPhotos.find('QR'))).toBe(true);
  await reset.getByRole('button', { name: '전체 명단 초기화' }).click();
  await confirm.click();
  await expectRoster(page, '');
  await expect(page.locator('#btnShuffle')).toBeDisabled();
  await expect(guest.locator('.shared-room-error')).toContainText('명단이 초기화');
  expect(await page.evaluate(() => !!roulette.roomPhotos.find('QR'))).toBe(false);
  await expect(page.locator('.shared-room-code')).toHaveText(code);
  await expect(page.locator('.broadcast-open .broadcast-platform')).toHaveText(['투네이션']);
  await guest.locator('.shared-room-guest button').click();
  await expect(guest.locator('#participant-display-name')).toBeVisible();
  await guest.locator('#participant-display-name').fill('QR');
  await guest.locator('button[type=submit]').click();
  await expectRoster(page, 'QR');
  expect(await page.evaluate(() => !!roulette.roomPhotos.find('QR'))).toBe(false);
  await gift(page, 'fresh', 'Bob', 3000);
  await expectRoster(page, 'QR\nBob*3');
  await setBroadcast(page, false);
  await page.locator('.paused-broadcast button').click();
  await setSharing(page, false);
});

test('the in-place roster scrolls within its parent, supports long lists and leaves the local editor untouched', async ({
  page,
}) => {
  await openSettings(page);
  const local = await page.locator('#in_names').inputValue();
  await setBroadcast(page, true);
  await expect(page.locator('.left textarea')).toHaveCount(0);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  const frames = Array.from({ length: 65 }, (_, i) => events.gift(`item-${i}`, `Guest${i + 1}`, 1000));
  await provider(page, 'toonation', frames);
  await expect(page.locator('.roster-total')).toContainText('65명');
  await expect(page.locator('.roster-row')).toHaveCount(30);
  await page.locator('.roster-pages button').last().click();
  await expect(page.locator('.roster-name').first()).toHaveText('Guest31');
  await page.locator('.roster-search-toggle').click();
  await page.locator('.roster-search input').fill('Guest65');
  await expect(page.locator('.roster-name')).toHaveText('Guest65');
  await page.locator('.roster-search-toggle').click();
  for (const [width, height] of [
    [1365, 850],
    [820, 680],
    [390, 844],
    [320, 568],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => {
      const bounds = (selector) => document.querySelector(selector).getBoundingClientRect();
      const panel = bounds('#settings');
      const left = bounds('.has-roster');
      const right = bounds('.settings-panel');
      const list = document.querySelector('.roster-list');
      const before = bounds('#btnStart');
      list.scrollTop = list.scrollHeight;
      return {
        spare: Math.abs(left.height - right.height),
        listHeight: list.clientHeight,
        scroll: list.scrollTop,
        leftOverflow: left.right > panel.right + 1 || left.left < panel.left - 1,
        overflow: list.scrollWidth - list.clientWidth,
        pinned:
          before.bottom === bounds('#btnStart').bottom &&
          before.bottom <= panel.bottom &&
          before.bottom <= window.innerHeight,
      };
    });
    if (width > 750) expect(layout.spare).toBeLessThanOrEqual(1);
    expect(layout.listHeight).toBeGreaterThan(30);
    expect(layout.scroll).toBeGreaterThan(0);
    expect(layout.leftOverflow).toBe(false);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    expect(layout.pinned).toBe(true);
  }
  await expandSettings(page);
  await setBroadcast(page, false);
  await expect(page.locator('#in_names')).toHaveValue(local.replaceAll(',', '\n'));
  await page.locator('.paused-broadcast button').click();
});

test('a returning host receives paged photos once and resumes saved links only by turning on broadcasting', async ({
  page,
  context,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  await setBroadcast(page, true);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await link(page, 'twitch');
  await page.locator('.broadcast-x').click();
  const frames = Array.from({ length: 45 }, (_, index) => {
    const frame = JSON.parse(events.twitch[0]);
    frame.metadata.message_id = `receipt${index}`;
    Object.assign(frame.payload.event, {
      message_id: `item${index}`,
      chatter_user_id: String(9382001 + index),
      chatter_user_name: `Viewer${index + 1}`,
    });
    return JSON.stringify(frame);
  });
  await provider(page, 'twitch', frames);
  const allPhotos = () =>
    page.evaluate(() =>
      Array.from({ length: 45 }, (_, i) => !!window.roulette?.roomPhotos?.find(`Viewer${i + 1}`)).every(Boolean)
    );
  await expect.poll(allPhotos, { timeout: 20000 }).toBe(true);
  const pages = [];
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(payload.toString());
      if (message.type === 'room.avatars') pages.push(message.images.length);
    })
  );
  await page.reload();
  await expandSettings(page);
  await expect.poll(allPhotos, { timeout: 20000 }).toBe(true);
  expect(pages).toEqual([20, 20, 5]);
  await expect(page.locator('.roster-portrait canvas')).toHaveCount(30);
  const check = Promise.withResolvers();
  await page.route('**/api/broadcast/platforms', async (route) => {
    await check.promise;
    await route.continue();
  });
  try {
    await page.locator('#settings-tabs-tab-broadcast').click();
    await expect(page.locator('.broadcast-platform, dialog.broadcast')).toHaveCount(0);
    await expect.poll(async () => (await provider(page)).active).toEqual([]);
    await expect(page.locator('#chkBroadcast')).not.toBeChecked();
    await setBroadcast(page, true);
    await expect(page.locator('.broadcast-platform[aria-busy=true]')).toHaveText(['트위치']);
  } finally {
    check.resolve();
  }
  await expect(page.locator('.broadcast-platform[aria-busy=false]')).toHaveText(['트위치']);
  await expect(page.locator('.roster-portrait canvas')).toHaveCount(30);
  await page.locator('#show-member-photos').uncheck();
  await expect(page.locator('.roster-portrait canvas')).toHaveCount(0);
  await setBroadcast(page, false);
  await expect(page.locator('#in_names')).toBeEditable();
  expect(await page.evaluate(() => !!roulette.roomPhotos.find('Viewer1'))).toBe(false);
});

test('remembered providers reconnect only on switch-on and use one shared KRW policy across new tabs', async ({
  page,
  context,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  await setBroadcast(page, true);
  const dialog = page.locator('dialog.broadcast');
  for (const source of ['twitch', 'chzzk', 'toonation']) await link(page, source);
  await expect(dialog.locator('small[role=alert]')).toHaveCount(0);
  await expect(dialog.locator('#broadcast-chat')).toBeEnabled();
  await expect(dialog.locator('#broadcast-commands')).toBeEnabled();
  await dialog.locator('#broadcast-commands').fill('!go');
  await dialog.locator('#broadcast-chat').uncheck();
  await dialog.locator('[data-provider=twitch]').click();
  await expect(dialog.locator('#broadcast-chat')).not.toBeChecked();
  await expect(dialog.locator('#broadcast-commands')).toHaveValue('!go');
  await dialog.locator('#broadcast-step').fill('2000');
  await dialog.locator('#broadcast-step').press('Enter');
  await dialog.locator('#broadcast-cap').fill('25');
  await dialog.locator('#broadcast-cap').press('Enter');
  const rates = page.locator('dialog.broadcast-rate-dialog');
  await expect(rates).toHaveCount(0);
  await dialog.locator('.broadcast-edit-rates').click();
  await expect(rates.locator('small')).toContainText('후원 1단위당 원화 금액');
  const bits = rates.locator('#broadcast-rate-bits');
  const cheese = rates.locator('#broadcast-rate-cheese');
  const cash = rates.locator('#broadcast-rate-cash');
  const balloons = rates.locator('#broadcast-rate-star-balloon');
  await expect(bits).toHaveValue('10');
  await expect(cheese).toHaveValue('1');
  await expect(cash).toHaveValue('1');
  await expect(balloons).toHaveValue('100');
  await bits.fill('50');
  await rates.getByRole('button', { name: '취소' }).click();
  await expect(dialog).toBeVisible();
  await dialog.locator('.broadcast-edit-rates').click();
  await expect(bits).toHaveValue('10');
  await bits.fill('19.99');
  await cheese.fill('2');
  await cash.fill('0.5');
  await balloons.fill('120');
  await rates.locator('[type=submit]').click();
  await expect(rates).toHaveCount(0);
  await dialog.locator('[data-provider=toonation]').click();
  await expect(dialog.locator('#broadcast-step')).toHaveValue('2000');
  await dialog.locator('.broadcast-x').click();
  const cookies = async () => (await context.cookies()).filter((item) => item.name.includes('mr_saved_'));
  await expect.poll(async () => (await cookies()).length).toBe(3);
  for (const cookie of await cookies()) {
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe('Strict');
    expect(cookie.expires - Date.now() / 1000).toBeGreaterThan(29 * 86400);
    expect(cookie.value).toMatch(/^[\w-]{43}$/);
  }
  expect(await page.evaluate(() => document.cookie)).not.toContain('mr_saved_');
  const initial = await provider(page);
  await setBroadcast(page, false);
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
  await page.close();

  const next = await context.newPage();
  const uploads = [];
  const responses = [];
  next.on('request', (request) => uploads.push(request.url(), request.postData() ?? ''));
  next.on('response', (res) => {
    if (res.url().includes('/broadcast/') && res.status() === 200) responses.push(res.text().catch(() => ''));
  });
  await openSettings(next);
  await setSharing(next, true);
  await next.locator('.shared-room-code').waitFor();
  await next.locator('#settings-tabs-tab-broadcast').click();
  await expect(next.locator('#chkBroadcast')).not.toBeChecked();
  expect((await provider(next)).active).toEqual([]);
  expect(uploads.join(' ')).not.toContain('/restore');
  await setBroadcast(next, true);
  await expect(next.locator('.broadcast-platform[aria-busy=false]')).toHaveText(platformNames('ko'));
  await expect(next.locator('dialog.broadcast')).toHaveCount(0);
  expect((await provider(next)).exchanges).toBe(initial.exchanges);
  expect((await provider(next)).renewals).toBe(initial.renewals + 2);
  await next.locator('.broadcast-open').click();
  const restored = next.locator('dialog.broadcast');
  await expect(restored.locator('#broadcast-chat')).not.toBeChecked();
  await expect(restored.locator('#broadcast-commands')).toHaveValue('!go');
  await expect(restored.locator('#broadcast-step')).toHaveValue('2000');
  await expect(restored.locator('#broadcast-cap')).toHaveValue('25');
  await restored.locator('.broadcast-edit-rates').click();
  await expect(next.locator('#broadcast-rate-bits')).toHaveValue('19.99');
  await expect(next.locator('#broadcast-rate-cheese')).toHaveValue('2');
  await expect(next.locator('#broadcast-rate-cash')).toHaveValue('0.5');
  await expect(next.locator('#broadcast-rate-star-balloon')).toHaveValue('120');
  await next.locator('.broadcast-rate-reset').click();
  await expect(next.locator('#broadcast-rate-bits')).toHaveValue('10');
  await next.locator('.broadcast-rate-dialog .broadcast-x').click();
  await provider(next, 'twitch', [events.twitch[0].replace('!참가', '!go'), events.twitch[2]]);
  await expectRoster(next, 'June*2');
  await provider(
    next,
    'chzzk',
    events.chzzk.map((frame) => frame.replaceAll('June', 'ChzzkGuest'))
  );
  await expectRoster(next, 'June*2\nChzzkGuest*2');
  await gift(next, 'shared-krw', 'Moon', 8500);
  await expectRoster(next, 'June*2\nChzzkGuest*2\nMoon*2');
  await restored.locator('[data-provider=twitch]').click();
  await restored.locator('.broadcast-stop').click();
  await expect.poll(async () => (await cookies()).length).toBe(2);
  expect((await cookies()).some((cookie) => cookie.name.endsWith('twitch'))).toBe(false);
  await restored.locator('.broadcast-x').click();
  await setBroadcast(next, false);
  await next.locator('.paused-broadcast button').click();
  await expect.poll(async () => (await cookies()).length).toBe(0);
  expect(uploads.concat(await Promise.all(responses)).join(' ')).not.toMatch(
    /test-access|test-refresh|fixture-key|MockSecret|toon\.at\/widget/
  );
  await setBroadcast(next, true);
  await expect(next.locator('dialog.broadcast')).toBeVisible();
  expect((await provider(next)).active).toEqual([]);
});

test('saved badges pulse before room creation and settle independently as providers reconnect', async ({
  page,
  context,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  await setBroadcast(page, true);
  for (const source of ['twitch', 'toonation', 'chzzk']) await link(page, source);
  await expect.poll(async () => (await context.cookies()).filter((c) => c.name.includes('mr_saved_')).length).toBe(3);
  await page.locator('.broadcast-x').click();
  await setBroadcast(page, false);
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
  await page.close();

  const next = await context.newPage();
  const badges = next.locator('.broadcast-open .broadcast-platform');
  const pending = next.locator('.broadcast-platform[aria-busy=true]');
  const live = next.locator('.broadcast-platform[aria-busy=false]');
  const room = Promise.withResolvers();
  const check = Promise.withResolvers();
  const twitch = Promise.withResolvers();
  const hold = (gate) => async (route) => {
    await gate.promise;
    await route.continue();
  };
  await next.route('**/api/rooms?mode=broadcast*', hold(room));
  await next.route('**/api/broadcast/platforms', hold(check));
  await next.route('**/broadcast/twitch/restore', hold(twitch));
  await next.route('**/broadcast/toonation/restore', (route) => route.fulfill({ status: 401 }));
  try {
    const preflight = next.waitForRequest('**/api/broadcast/platforms');
    await openSettings(next);
    await next.locator('#settings-tabs-tab-broadcast').click();
    await preflight;
    await expect(badges).toHaveCount(0);
    await expect(next.locator('.saved-broadcast')).toHaveCount(0);
    await next.locator('#chkBroadcast').check();
    await expect(pending).toHaveText(platformNames('ko'));
    await expect(next.locator('#in_names')).toBeVisible();
    await expect(pending.first()).not.toHaveCSS('animation-name', 'none');
    const badge = await pending.nth(1).elementHandle();
    const status = next.waitForRequest('**/api/broadcast/platforms');
    room.resolve();
    await status;
    await expect(pending).toHaveText(platformNames('ko'));
    await expect(next.locator('.broadcast-open')).toBeDisabled();
    check.resolve();
    await expect(live).toHaveText(['치지직']);
    await expect(live).toHaveCSS('opacity', '1');
    await expect(live).toHaveCSS('animation-name', 'none');
    await expect(live).toHaveCSS('filter', 'none');
    await expect(live).toHaveCSS('transform', 'none');
    await expect(pending).toHaveText(['트위치']);
    await expect(pending).toHaveAttribute('title', '연결 중…');
    await expect(badges).toHaveText(['치지직', '트위치']);
    expect(await pending.evaluate((node, previous) => node === previous, badge)).toBe(true);
    const cycle = await pending.evaluate((node) => {
      const [pulse] = node.getAnimations();
      const duration = pulse.effect.getTiming().duration;
      pulse.pause();
      const frames = [0, 0.5, 1].map((phase) => {
        pulse.currentTime = duration * phase;
        const { filter, opacity, transform } = getComputedStyle(node);
        const scale = new DOMMatrixReadOnly(transform).a;
        const { x, width } = node.getBoundingClientRect();
        return { filter, opacity, scale, center: x + width / 2, buttonWidth: node.parentElement.offsetWidth };
      });
      pulse.play();
      return frames;
    });
    expect(cycle.map((frame) => frame.filter)).toEqual(['brightness(0.75)', 'brightness(1)', 'brightness(0.75)']);
    expect(cycle.map((frame) => frame.opacity)).toEqual(['1', '1', '1']);
    for (const [index, frame] of cycle.entries()) {
      expect(frame.scale).toBeCloseTo(index === 1 ? 1 : 0.9);
      expect(frame.center).toBeCloseTo(cycle[0].center, 1);
      expect(frame.buttonWidth).toBe(cycle[0].buttonWidth);
    }
    await next.emulateMedia({ reducedMotion: 'reduce' });
    await expect(pending).toHaveCSS('animation-name', 'none');
    await expect(pending).toHaveCSS('opacity', '1');
    await expect(pending).toHaveCSS('filter', 'brightness(0.8)');
    await expect(pending).toHaveCSS('transform', 'none');
    twitch.resolve();
    await expect(live).toHaveText(['치지직', '트위치']);
    await expect(live.last()).toHaveCSS('opacity', '1');
    await expect(live.last()).toHaveCSS('filter', 'none');
    await expect(live.last()).toHaveCSS('transform', 'none');
    await expect(pending).toHaveCount(0);
    await expect(next.locator('dialog.broadcast')).toHaveCount(0);
    await setBroadcast(next, false);
    await expect(badges).toHaveCount(0);
  } finally {
    room.resolve();
    check.resolve();
    twitch.resolve();
  }
});

test('badge hints never grant a login and are cleared when the server has no saved links', async ({ page }) => {
  await openSettings(page);
  await page.evaluate(() => {
    localStorage.setItem('mbr_broadcast_badge_twitch', String(Date.now() + 60000));
    localStorage.setItem('mbr_broadcast_badge_chzzk', String(Date.now() - 1000));
    localStorage.setItem('mbr_broadcast_badge_toonation', 'invalid');
  });
  const restores = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/restore')) restores.push(request.url());
  });
  const check = Promise.withResolvers();
  await page.route('**/api/broadcast/platforms', async (route) => {
    await check.promise;
    await route.continue();
  });
  try {
    await setBroadcast(page, true);
    await expect(page.locator('.broadcast-platform')).toHaveText(['트위치']);
    await expect(page.locator('.broadcast-platform')).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('.saved-broadcast')).toHaveCount(0);
  } finally {
    check.resolve();
  }
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  await expect(page.locator('.broadcast-platform')).toHaveCount(0);
  expect(
    await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('mbr_broadcast_badge_')))
  ).toEqual([]);
  expect(restores).toEqual([]);
  expect((await provider(page)).active).toEqual([]);
});

test('saved connections can be erased with the broadcast switch off and no active room', async ({ page, context }) => {
  await openSettings(page);
  await setBroadcast(page, true);
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await setBroadcast(page, false);
  await expect.poll(async () => (await provider(page)).active).toEqual([]);
  await expect(page.locator('.paused-broadcast')).toBeVisible();
  // A login saved by an earlier version has its cookie but no local badge hint.
  await page.evaluate(() => localStorage.removeItem('mbr_broadcast_badge_toonation'));
  const next = await context.newPage();
  const requests = [];
  next.on('request', (request) => requests.push(new URL(request.url()).pathname));
  await openSettings(next);
  await next.locator('#settings-tabs-tab-broadcast').click();
  await expect(next.locator('.saved-broadcast')).toContainText('투네이션');
  expect(await next.evaluate(() => Number(localStorage.getItem('mbr_broadcast_badge_toonation')) > Date.now())).toBe(
    true
  );
  await expect(next.locator('#chkBroadcast')).not.toBeChecked();
  await next.locator('.saved-broadcast button').click();
  await expect(next.locator('.saved-broadcast')).toHaveCount(0);
  expect(await next.evaluate(() => localStorage.getItem('mbr_broadcast_badge_toonation'))).toBeNull();
  expect(requests).not.toContain('/api/rooms');
  expect(requests.some((path) => path.endsWith('/restore'))).toBe(false);
  expect((await context.cookies()).filter((cookie) => cookie.name.includes('mr_saved_'))).toHaveLength(0);
  expect((await provider(next)).active).toEqual([]);
  await page.bringToFront();
  await expect(page.locator('.paused-broadcast')).toHaveCount(0);
  await setBroadcast(page, true);
  await expect(page.locator('dialog.broadcast')).toBeVisible();
  expect((await provider(page)).active).toEqual([]);
});

test('a delayed platform logout cannot close a room resumed for QR entry', async ({ page, context }) => {
  await openSettings(page);
  await setBroadcast(page, true);
  await link(page, 'toonation');
  await page.locator('.broadcast-x').click();
  await setBroadcast(page, false);
  await expect(page.locator('.paused-broadcast button')).toBeEnabled();

  const forgetting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  await page.route('**/broadcast/toonation/forget', async (route) => {
    forgetting.resolve();
    await resume.promise;
    await route.continue();
  });
  await page.locator('.paused-broadcast button').click();
  await forgetting.promise;
  await setSharing(page, true);
  const code = await page.locator('.shared-room-code').innerText();
  const done = page.waitForResponse('**/broadcast/toonation/forget');
  resume.resolve();
  expect((await done).ok()).toBe(true);

  const guest = await context.newPage();
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('AfterLogout');
  await guest.locator('button[type=submit]').click();
  await expectRoster(page, 'AfterLogout');
  await expect(page.locator('.shared-room-code')).toHaveText(code);
});

for (const source of ['chzzk', 'toonation']) {
  test(`${source} filters video, test and replay before registration and donation caps`, async ({
    page,
    context,
    baseURL,
  }) => {
    await fakeLogins(context, baseURL);
    await openSettings(page);
    await setBroadcast(page, true);
    await link(page, source);
    const dialog = page.locator('dialog.broadcast');
    const video = dialog.getByRole('checkbox', { name: '영상 후원 포함' });
    await expect(video).not.toBeChecked();
    const cap = dialog.locator('#broadcast-cap');
    await cap.fill('5');
    await cap.press('Enter');
    const frame = (id, media, flags = {}, name = 'Guest') => {
      if (source === 'chzzk')
        return (
          '42' +
          JSON.stringify([
            'DONATION',
            JSON.stringify({
              channelId: 'owner',
              donatorChannelId: name,
              donatorNickname: name,
              payAmount: '2000',
              donationType: media ? 'VIDEO' : 'CHAT',
              donationId: id,
              ...flags,
            }),
          ])
        );
      const packet = JSON.parse(events.gift(id, name, 2000));
      if (media) packet.content.video_info = { title: 'clip' };
      return JSON.stringify({ ...packet, ...flags });
    };
    await provider(page, source, [
      frame('v', true),
      frame('fake', false, { isTest: true }, 'Never'),
      frame('old', false, { replay: 1 }),
      frame('normal', false),
      frame('normal', false),
    ]);
    await expectRoster(page, 'Guest*2');
    const cards = page.locator('.room-notification[data-kind=donation]');
    await expect(cards).toHaveCount(1);
    await video.check();
    await expect
      .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('mbr_broadcast_rules_v1')).includeVideo))
      .toBe(true);
    await provider(page, source, [
      frame('test', true, { test: true }, 'Never'),
      frame('rerun', true, { isReplay: true }),
      frame('v', true),
      frame('v', true),
    ]);
    await expectRoster(page, 'Guest*4');
    await expect(cards).toHaveCount(2);
    await dialog.locator('#broadcast-donation').uncheck();
    await expect(video).toBeDisabled();
    await expect(video).toBeChecked();
    await dialog.locator('#broadcast-donation').check();
    await video.uncheck();
    await provider(page, source, [frame('off', true, {}, 'Never'), frame('last', false)]);
    await expectRoster(page, 'Guest*5');
    await dialog.locator('.broadcast-stop').click();
    await expect(video).toBeDisabled();
  });
}

for (const platform of ['twitch', 'chzzk']) {
  test(`${platform} uses the approved original for the single winner`, async ({ page, context, baseURL }) => {
    await fakeLogins(context, baseURL);
    await openSettings(page);
    await setBroadcast(page, true);
    await link(page, platform);
    await page.locator('.broadcast-x').click();
    const before = (await provider(page)).originals.length;
    const trace = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/photo')) trace.push('photo');
    });
    const original = page.waitForResponse((r) => r.url().endsWith(`/broadcast/${platform}/photo`));
    await provider(
      page,
      platform,
      events[platform].map((frame) => frame.replaceAll('private-acct', '72567195'))
    );
    const name = await page.locator('.roster-name').first().textContent();
    expect(name).toBeTruthy();
    await expect.poll(() => page.evaluate((n) => roulette.roomPhotos.find(n)?.naturalWidth, name)).toBe(3);
    expect(trace).toEqual([]);
    expect((await provider(page)).originals.length).toBe(before);
    await page.locator('#btnStart').click();
    await page.waitForFunction(() => roulette.roundState === 'running');
    expect(trace).toEqual([]);
    await page.evaluate(() => roulette.setSpeed(8));
    const response = await original;
    expect(response.status()).toBe(200);
    expect(await response.headerValue('cache-control')).toContain('no-store');
    await expect
      .poll(() => page.evaluate((n) => roulette.roomPhotos.forWinner(n)?.width, name), { timeout: 45000 })
      .toBe(512);
    expect(trace).toEqual(['photo']);
    expect((await provider(page)).originals.slice(before)).toEqual([platform]);
    expect(await page.evaluate((n) => roulette.roomPhotos.find(n).naturalWidth, name)).toBe(3);
    // A single participant wins again. Reuse the encoded portrait without
    // upgrading ordinary marbles or touching either network boundary.
    await page.locator('#btnShuffle').click();
    await page.locator('#btnStart').click();
    await page.waitForFunction(() => roulette.roundState === 'running');
    await page.evaluate(() => roulette.setSpeed(8));
    await expect
      .poll(() => page.evaluate((n) => roulette.roomPhotos.forWinner(n)?.width, name), { timeout: 45000 })
      .toBe(512);
    expect(trace).toEqual(['photo']);
    expect((await provider(page)).originals.slice(before)).toEqual([platform]);
  });
}

test('Fair preview and multi-winner results never download originals', async ({ page, context, baseURL }) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  const trace = [];
  page.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string' && payload.includes('"round.result"')) trace.push('result');
    })
  );
  page.on('request', (request) => {
    if (request.url().endsWith('/photo')) trace.push('photo');
  });
  await setBroadcast(page, true);
  await link(page, 'twitch');
  await link(page, 'chzzk');
  await page.locator('.broadcast-x').click();
  const before = (await provider(page)).originals.length;
  await provider(page, 'twitch', [events.twitch[0].replaceAll('private-acct', '72567195')]);
  await provider(page, 'chzzk', [events.chzzk[0].replaceAll('June', 'July')]);
  await expect
    .poll(() => page.evaluate(() => !!roulette.roomPhotos.find('June') && !!roulette.roomPhotos.find('July')))
    .toBe(true);
  await page.locator('#settings-tabs-tab-general').click();
  await page.locator('.btn-multi-winner').click();
  await page.locator('#in_rangeEnd').fill('2');
  await page.locator('#in_rangeEnd').blur();
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => roulette.roundState === 'running');
  await page.evaluate(async () => {
    await roulette.simulation.preview(roulette.exportReplay());
    roulette.setSpeed(8);
  });
  await expect.poll(() => trace, { timeout: 45000 }).toEqual(['result']);
  expect((await provider(page)).originals.length).toBe(before);
  await page.locator('#btnShuffle').click();
  await page.locator('.btn-first-winner').click();
  await page.locator('#settings-tabs-tab-fairness').click();
  await page.locator('#chkFairness').click();
  await expect(page.locator('#chkFairness')).toBeChecked();
  await page.locator('#sltFairnessMode').selectOption('complete');
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => roulette.roundState === 'running');
  const winner = await page.evaluate(async () => {
    const preview = await roulette.simulation.preview(roulette.exportReplay());
    return preview.winners[0].name;
  });
  expect(trace).toEqual(['result']);
  expect((await provider(page)).originals.length).toBe(before);
  await page.evaluate(() => roulette.setSpeed(8));
  await expect.poll(() => trace, { timeout: 45000 }).toEqual(['result', 'result', 'photo']);
  await expect
    .poll(async () => (await provider(page)).originals.slice(before))
    .toEqual([winner === 'June' ? 'twitch' : 'chzzk']);
});

for (const mode of ['broadcast', 'sharing', 'both']) {
  test(`first physics step in ${mode}`, async ({ page, context }) => {
    await openSettings(page);
    let guest;
    if (mode !== 'broadcast') {
      await setSharing(page, true);
      const code = await page.locator('.shared-room-code').innerText();
      guest = await context.newPage();
      await guest.goto(`/join?room=${code}`);
      await guest.locator('#participant-display-name').fill('Runner');
      await guest.locator('button[type=submit]').click();
      await expectRoster(page, 'Runner');
    }
    if (mode !== 'sharing') {
      await setBroadcast(page, true);
      await link(page, 'toonation');
      await page.locator('.broadcast-x').click();
      if (!guest) {
        await gift(page, 'latency', 'Runner', 1000);
        await expectRoster(page, 'Runner');
      }
    }
    await page.bringToFront();
    await page.evaluate(() => {
      const effects = roulette._presentationEffects;
      const update = effects.update.bind(effects);
      let start;
      document.querySelector('#btnStart').addEventListener(
        'click',
        () => {
          start = performance.now();
        },
        { capture: true, once: true }
      );
      effects.update = (...args) => {
        if (start !== undefined && roulette.roundState === 'running') {
          window.firstStep = performance.now() - start;
          effects.update = update;
        }
        return update(...args);
      };
    });
    await page.locator('#btnStart').click();
    await page.waitForFunction(() => window.firstStep > 0);
    const elapsed = await page.evaluate(() => window.firstStep);
    console.log('first-step-ms', mode, elapsed.toFixed(1));
    expect(elapsed).toBeLessThan(1400);
    if (guest) await guest.waitForFunction(() => roulette.roundState === 'running');
  });
}

test('a guest receiving scheduled and started together late requests exactly one physics sync', async ({
  page,
  context,
}) => {
  await openSettings(page);
  await setSharing(page, true);
  const code = await page.locator('.shared-room-code').innerText();
  const guest = await context.newPage();
  let syncs = 0;
  let delayed = false;
  let playbackJoined = false;
  await guest.routeWebSocket(/\/ws$/, (socket) => {
    const server = socket.connectToServer();
    const held = [];
    let resuming = false;
    socket.onMessage((data) => {
      const message = JSON.parse(data.toString());
      if (message.type === 'hello' && message.resumeToken) resuming = true;
      if (message.type === 'guest.sync-request') syncs++;
      server.send(data);
    });
    server.onMessage((data) => {
      const type = JSON.parse(data.toString()).type;
      if (resuming && type === 'joined') playbackJoined = true;
      if (type === 'round.scheduled') {
        delayed = true;
        setTimeout(() => {
          for (const frame of held.splice(0)) socket.send(frame);
        }, 450);
      }
      if (held.length || type === 'round.scheduled') held.push(data);
      else socket.send(data);
    });
  });
  await guest.goto(`/join?room=${code}`);
  await guest.locator('#participant-display-name').fill('Runner');
  await guest.locator('button[type=submit]').click();
  await expectRoster(page, 'Runner');
  // The join form disconnects before the playback page resumes on a second socket.
  await expect.poll(() => playbackJoined).toBe(true);
  await page.locator('#btnStart').click();
  await guest.waitForFunction(() => roulette.roundState === 'running', undefined, { timeout: 15000 });
  expect(delayed).toBe(true);
  expect(syncs).toBe(1);
  expect(await guest.evaluate(() => roulette.getSeed())).toBe(await page.evaluate(() => roulette.getSeed()));
});

test('SOOP standalone receives chat and gates video and ad balloons independently', async ({
  page,
  context,
  baseURL,
}) => {
  await fakeLogins(context, baseURL);
  await openSettings(page);
  await setBroadcast(page, true);
  await link(page, 'soop');
  const video = page.locator('#broadcast-video');
  const ad = page.locator('#broadcast-ad-balloon');
  await expect(video).not.toBeChecked();
  await expect(ad).not.toBeChecked();
  const movie = { code: 105, fields: ['', 'owner', 'viewer', 'Viewer', '20', '1'] };
  const advert = { code: 87, fields: ['', 'owner', 'viewer', 'Viewer', '', '', '', '', '', '30', '1'] };
  await provider(page, 'soop', [movie, advert, { code: 5, fields: ['!join', 'viewer', '', '', '', 'Viewer'] }]);
  await expectRoster(page, 'Viewer');
  await video.check();
  await provider(page, 'soop', [movie, advert]);
  await expectRoster(page, 'Viewer*3');
  await ad.check();
  await provider(page, 'soop', [advert, advert]);
  await expectRoster(page, 'Viewer*6');
});
