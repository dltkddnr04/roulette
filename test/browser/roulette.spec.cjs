const { statSync } = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

async function openSettings(page) {
  await expect(page.locator('#in_names')).toBeVisible();
  const toggle = page.locator('.btn-toggle-settings');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
}

async function setNames(page, text) {
  const field = page.locator('#in_names');
  await field.fill(text);
  await field.blur();
}

async function trackResults(page) {
  await page.waitForFunction(() => window.roulette?.isReady);
  await page.evaluate(() => {
    window.winningNames = [];
    window.roulette.addEventListener('goal', (e) => window.winningNames.push(e.detail.winners));
  });
}

test('startup defers physics on the join page and unused storage and recording on the game page', async ({ page }) => {
  const versioned = [];
  const wasmRequests = [];
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (/\.[a-f0-9]{8}\.(?:js|css|wasm)$/.test(path)) versioned.push([path, response.headers()['cache-control']]);
  });
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('.wasm')) wasmRequests.push(request.url());
  });
  await page.addInitScript(() => {
    window.startup = { databases: [], streams: 0 };
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      window.startup.databases.push(args[0]);
      return open.apply(this, args);
    };
    const capture = HTMLCanvasElement.prototype.captureStream;
    if (capture) {
      HTMLCanvasElement.prototype.captureStream = function (...args) {
        window.startup.streams++;
        return capture.apply(this, args);
      };
    }
  });
  const join = await page.goto('/join?room=1234567890');
  expect(join.headers()['cache-control'] ?? '').not.toContain('immutable');
  expect(join.headers()['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval' 'sha256-");
  expect(join.headers()['content-security-policy']).toContain("connect-src 'self'");
  expect(join.headers()['x-content-type-options']).toBe('nosniff');
  await expect(page.locator('#participant-display-name')).toBeVisible();
  expect(wasmRequests).toHaveLength(0);
  expect(await page.evaluate(() => window.startup)).toEqual({ databases: [], streams: 0 });

  await page.goto('/');
  await openSettings(page);
  await expect(page.locator('#btnStart')).toBeEnabled();
  expect(wasmRequests).toHaveLength(1);
  expect(versioned.some(([name]) => name.endsWith('.wasm'))).toBe(true);
  for (const [name, policy] of versioned) expect(policy, name).toBe('public, max-age=31536000, immutable');
  expect(await page.evaluate(() => window.startup)).toEqual({ databases: [], streams: 0 });
  await page.locator('#settings-tabs-tab-branding').click();
  await expect.poll(() => page.evaluate(() => window.startup.databases)).toContain('marble-roulette-sponsors');
});

test('name and winner sections stay distinct and usable in compact settings', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  const field = page.getByRole('textbox', { name: '이름들을 입력하세요' });
  const rank = page.getByRole('group', { name: '당첨 순위' });
  const selected = 'rgb(51, 51, 51)';
  const unselected = 'rgb(144, 144, 144)';
  await expect(field).toHaveCSS('background-color', unselected);
  await expect(page.locator('#settings-tabs-tab-general')).toHaveCSS('background-color', selected);
  await expect(page.locator('label[for=in_names]')).toHaveCSS('background-color', selected);
  await expect(page.locator('.settings-row-winner .settings-row-label')).toHaveCSS('background-color', selected);
  const skills = page.locator('#chkSkill');
  await skills.uncheck();
  await expect(skills).toHaveCSS('background-color', unselected);
  await skills.check();
  await expect(skills).toHaveCSS('background-color', selected);
  await setNames(page, 'A,B,C,D');
  for (const [width, height] of [
    [568, 320],
    [320, 568],
  ]) {
    await page.setViewportSize({ width, height });
    await openSettings(page);
    const multiple = rank.locator('.btn-multi-winner');
    await multiple.click();
    await expect(multiple).toHaveCSS('background-color', selected);
    await expect(rank.locator('.btn-first-winner')).toHaveCSS('background-color', unselected);
    await page.locator('#in_rangeStart').fill('2');
    await page.locator('#in_rangeEnd').fill('3');
    await page.locator('#in_rangeEnd').blur();
    await expect.poll(() => page.evaluate(() => roulette.getWinnerRange())).toEqual({ start: 1, end: 2 });
    await rank.locator('.btn-first-winner').click();
    await expect(page.locator('#in_rangeStart')).toBeHidden();
    await page.locator('label[for=in_names]').click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('A,B,C,D');
  }
});

test('input validation, keyboard tabs and local sponsor persistence', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  await expect(page.getByRole('tab', { name: '게임', exact: true })).toHaveAttribute('aria-selected', 'true');
  for (const invalid of ['가온,나리*0', '가온*1001']) {
    await setNames(page, invalid);
    await expect(page.locator('#btnStart')).toBeDisabled();
    await expect(page.locator('#in_names')).toHaveValue(invalid);
  }
  await setNames(page, 'constructor,__proto__,꽉변,꽉 변호사');
  await expect(page.locator('#btnStart')).toBeEnabled();
  await page.waitForFunction(() => window.roulette.getCount() === 4);
  await page.locator('#settings-tabs-tab-general').press('End');
  await expect(page.locator('#settings-tabs-tab-branding')).toBeFocused();
  await page.locator('#inSponsorFiles').setInputFiles(path.resolve(__dirname, '../../assets/images/chamru.png'));
  await expect(page.locator('#sltSponsor option')).toHaveCount(2);
  await page.locator('#chkSponsorsEnabled').click();
  await expect(page.locator('#chkSponsorsEnabled')).toBeChecked();
  await page.reload();
  await openSettings(page);
  await page.locator('#settings-tabs-tab-branding').click();
  await expect(page.locator('#chkSponsorsEnabled')).toBeChecked();
  await expect(page.locator('#sltSponsor option:checked')).toHaveText('chamru.png');
  await page.locator('#btnDeleteSponsor').click();
  await expect(page.locator('#sltSponsor option')).toHaveCount(1);
});

test('large participant lists can be searched, edited and paged', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  await setNames(page, Array.from({ length: 1000 }, (_, i) => `Name${i + 1}`).join(','));
  await page.locator('#settings-tabs-tab-fairness').click();
  await page.locator('#chkFairness').click();
  await expect(page.locator('#chkFairness')).toBeChecked();
  await page.locator('#sltFairnessMode').selectOption('complete');
  const rows = page.locator('.fairness-participant');
  await expect(rows).toHaveCount(40);
  const search = page.getByRole('searchbox', { name: '참가자 검색' });
  await search.fill('Name1000');
  await expect(rows).toHaveCount(1);
  const excluded = rows.locator('input[id^=exclude-]');
  await excluded.click();
  await expect(excluded).toBeChecked();
  await search.clear();
  await page.getByRole('button', { name: '다음', exact: true }).click();
  await expect(rows.first().locator('.fairness-participant-name')).toHaveText('Name41');
});

test('the saved draw agrees with a replay and updates in other tabs', async ({ page, context, browserName }) => {
  await page.goto('/');
  await openSettings(page);
  await setNames(page, '하나,둘,셋,넷');
  if (browserName === 'chromium') await page.locator('#chkAutoRecording').check();
  await page.locator('#settings-tabs-tab-fairness').click();
  await page.locator('#chkFairness').click();
  await expect(page.locator('#chkFairness')).toBeChecked();
  await page.locator('#sltFairnessMode').selectOption('complete');
  await trackResults(page);
  const download = browserName === 'chromium' ? page.waitForEvent('download') : null;
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => window.roulette.roundState === 'running');
  const predicted = await page.evaluate(async () => {
    const game = window.roulette;
    game.setSpeed(6);
    return (await game.simulation.preview(game.exportReplay())).winners.map((w) => w.name);
  });
  await page.waitForFunction(() => window.winningNames.length > 0);
  expect(await page.evaluate(() => window.winningNames[0])).toEqual(predicted);
  if (download) expect(statSync(await (await download).path()).size).toBeGreaterThan(0);
  await expect(page.locator('.fairness-draw')).toHaveCount(1);
  await expect(page.locator('.fairness-draw')).toContainText(predicted[0]);
  await page.locator('.fairness-draw summary').click();
  await expect(page.locator('.fairness-draw-details-content')).toContainText('하나');
  const peer = await context.newPage();
  await peer.goto('/');
  await peer.waitForFunction(() => window.roulette?.getCount() === 4);
  const snapshot = await peer.evaluate(() => window.roulette.getFairnessState());
  expect(snapshot.recentDraws[0].status).toBe('confirmed');
  expect(snapshot.recentDraws[0].winners[0].entryDisplayName).toBe(predicted[0]);
  const id = snapshot.participants[0].id;
  await peer.evaluate((id) => window.roulette.setFairnessParticipantExcluded(id, true), id);
  await expect(page.locator(`#exclude-${id}`)).toBeChecked();
});

test('legacy and current contact rules agree with their own replays', async ({ page }) => {
  await page.goto('/');
  await trackResults(page);
  const results = [];
  for (const ruleset of [1, 2]) {
    const expected = await page.evaluate(async (version) => {
      const game = window.roulette;
      const replay = {
        version: 1,
        ...(version === 2 && { rulesetVersion: 2 }),
        seed: 'match-29',
        mapIndex: 1,
        participants: ['A', 'B', 'C', 'D', 'E/2', 'F/2', 'G/2', 'H/2'],
        winnerRange: { start: 0, end: 0 },
        skillsEnabled: true,
      };
      const prediction = await game.simulation.preview(replay);
      game.loadReplay(replay);
      game.setSpeed(8);
      await game.start();
      return { winner: prediction.winners[0], exported: game.exportReplay() };
    }, ruleset);
    expect(expected.winner.marbleId).toBe(ruleset === 1 ? 6 : 3);
    expect(expected.exported.rulesetVersion).toBe(ruleset);
    await page.waitForFunction((count) => window.winningNames.length === count, ruleset);
    const result = await page.evaluate(() => window.winningNames.at(-1));
    expect(result).toEqual([expected.winner.name]);
    results.push(result);
  }
  expect(results[0]).not.toEqual(results[1]);
  await page.evaluate(() => {
    window.roulette.reset();
    window.roulette.setMarbles(['A', 'B']);
  });
  expect(await page.evaluate(() => window.roulette.exportReplay().rulesetVersion)).toBe(2);
});

test('failed WASM initialization shows an actionable error', async ({ page }) => {
  await page.route('**/*.wasm*', (route) => route.abort());
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('새로고침');
});

test('late guests follow the running race and enter the next round', async ({ page: host, context }) => {
  await host.goto('/');
  await openSettings(host);
  await setNames(host, 'Local A,Local B');
  await host.locator('.btn-last-winner').click();
  await host.locator('#settings-tabs-tab-sharing').click();
  await host.locator('#chkSharedRoom').click();
  const qr = host.locator('.shared-room-qr-wrap img');
  await expect(qr).toHaveJSProperty('naturalWidth', 220);
  const code = await host.locator('.shared-room-code').innerText();
  await expect(host.locator('#btnStart')).toBeDisabled();
  const join = async (name) => {
    const guest = await context.newPage();
    await guest.goto(`/join?room=${code}`);
    await guest.locator('#participant-display-name').fill(name);
    await guest.locator('button[type=submit]').click();
    await trackResults(guest);
    return guest;
  };
  const running = (page) =>
    page.waitForFunction(() => window.roulette.roundState === 'running', undefined, { timeout: 15000 });
  await trackResults(host);
  const guests = await Promise.all(['One', 'Two'].map(join));
  await host.waitForFunction(() => window.roulette.getCount() === 2);
  await expect(host.locator('#in_names')).toHaveCount(0);
  await expect(host.locator('.left .roster-row')).toHaveCount(2);
  await expect(host.locator('.left .roster-tools')).toHaveCount(0);
  const before = await host.evaluate(() => window.roulette.exportReplay());
  await host.locator('#btnShuffle').click();
  const after = await host.evaluate(() => window.roulette.exportReplay());
  expect(after.seed).not.toEqual(before.seed);
  expect(after.participants).toEqual(before.participants);
  await host.locator('#btnStart').click();
  await Promise.all([host, ...guests].map(running));
  await expect(host.locator('#btnShuffle')).toBeDisabled();
  for (const client of [host, ...guests]) expect(await client.evaluate(() => roulette.getSeed())).toBe(after.seed);
  await expect(qr).toBeHidden();
  const late = await join('Late');
  await running(late);
  const clients = [host, ...guests, late];
  for (const count of [2, 3]) {
    if (count === 3) {
      const completed = await host.evaluate(() => roulette.getSeed());
      await host.locator('#btnShuffle').click();
      const shuffled = await host.evaluate(() => roulette.getSeed());
      expect(shuffled).not.toBe(completed);
      await host.locator('#btnStart').click();
      await Promise.all(clients.map(running));
      for (const client of clients) expect(await client.evaluate(() => roulette.getSeed())).toBe(shuffled);
    }
    const state = await host.evaluate(() => window.roulette.getState());
    expect(state.count).toBe(count);
    for (const page of clients) {
      expect(await page.evaluate(() => window.roulette.exportReplay().rulesetVersion)).toBe(2);
    }
    expect(state.winnerRange).toEqual({ start: count - 1, end: count - 1 });
    await host.evaluate(() => window.roulette.setSpeed(5));
    await Promise.all(clients.map((p) => p.waitForFunction((n) => window.winningNames.length === n, count - 1)));
    const results = await Promise.all(clients.map((p) => p.evaluate(() => window.winningNames.at(-1))));
    expect(results[0]).toHaveLength(1);
    for (const winners of results) expect(winners).toEqual(results[0]);
    await expect(host.locator('#btnStart')).toBeVisible();
    await expect(host.locator('#btnStart')).toBeEnabled();
  }
  await host.locator('#chkSharedRoom').click();
  await expect(host.locator('.shared-room-host')).toHaveCount(0);
  await expect(host.locator('#in_names')).toHaveValue(/Local A[,\n]Local B/);
  expect(await host.evaluate(() => localStorage.getItem('mbr_names'))).toBe('Local A,Local B');
});

test('a silent recorder cannot block a Fair race or leak the stream', async ({ page }) => {
  await page.addInitScript(() => {
    window.__stoppedTracks = 0;
    HTMLCanvasElement.prototype.captureStream = () => ({
      getTracks: () => [{ stop: () => window.__stoppedTracks++ }],
    });
    window.MediaRecorder = class {
      state = 'inactive';
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
      }
    };
  });
  await page.goto('/');
  await openSettings(page);
  await setNames(page, 'One,Two,Three');
  await page.locator('#chkAutoRecording').check();
  await page.locator('#settings-tabs-tab-fairness').click();
  await page.locator('#chkFairness').click();
  await expect(page.locator('#chkFairness')).toBeChecked();
  await trackResults(page);
  await page.evaluate(() => {
    window.roulette.addEventListener('message', ({ detail }) => {
      if (detail === 'Video recording failed') window.__recordingFailed = true;
    });
    window.roulette.setSpeed(8);
  });
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => window.__recordingFailed && window.winningNames.length === 1, undefined, {
    timeout: 45000,
  });
  const result = await page.evaluate(async () => {
    const state = await window.roulette.getFairnessState();
    return { tracks: window.__stoppedTracks, results: state.recentDraws.map((draw) => draw.status) };
  });
  expect(result).toEqual({ tracks: 1, results: ['confirmed'] });
});
