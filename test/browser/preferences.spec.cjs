const { test, expect } = require('@playwright/test');

async function openSettings(page) {
  await expect(page.locator('#in_names')).toBeVisible();
  const toggle = page.locator('.btn-toggle-settings');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
}

async function setNames(page, names) {
  const input = page.locator('#in_names');
  await input.fill(names);
  await input.blur();
}

test('general settings and requested winner range survive reload and roster changes', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  await setNames(page, 'A,B,C,D,E');
  await page.locator('.btn-multi-winner').click();
  await page.locator('#in_rangeStart').fill('3');
  await page.locator('#in_rangeStart').blur();
  await page.locator('#in_rangeEnd').fill('5');
  await page.locator('#in_rangeEnd').blur();
  await page.locator('#sltMap').selectOption('1');
  await page.locator('#chkAutoRecording').check();
  await page.locator('#chkSkill').uncheck();
  await page.locator('#settings-tabs-tab-environment').click();
  await page.locator('#sltRenderScale').selectOption('1');
  await page.locator('#chkDarkMode').uncheck();
  await expect(page.locator('#chkNotifications')).toBeChecked();
  await page.locator('#chkNotifications').uncheck();
  await setNames(page, 'A,B');
  await page.reload();
  await openSettings(page);
  await expect(page.locator('.btn-multi-winner')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#in_rangeStart')).toHaveValue('3');
  await expect(page.locator('#in_rangeEnd')).toHaveValue('5');
  await expect(page.locator('#sltMap')).toHaveValue('1');
  await expect(page.locator('#chkAutoRecording')).toBeChecked();
  await expect(page.locator('#chkSkill')).not.toBeChecked();
  await page.locator('#settings-tabs-tab-environment').click();
  await expect(page.locator('#sltRenderScale')).toHaveValue('1');
  await expect(page.locator('#chkDarkMode')).not.toBeChecked();
  await expect(page.locator('#chkNotifications')).not.toBeChecked();
  await expect(page.locator('html')).toHaveClass(/light/);
  await expect.poll(() => page.evaluate(() => window.roulette.getWinnerRange())).toEqual({ start: 1, end: 1 });
  await expect.poll(() => page.evaluate(() => window.roulette.getCurrentMap().index)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.roulette.getSkillsEnabled())).toBe(false);
  await expect.poll(() => page.evaluate(() => window.roulette.getTheme())).toBe('light');
  await setNames(page, 'A,B,C,D,E');
  await expect.poll(() => page.evaluate(() => window.roulette.getWinnerRange())).toEqual({ start: 2, end: 4 });
});

test('custom and last winner choices restore against the current roster', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  await setNames(page, 'A,B,C,D');
  await page.locator('#in_winningRank').fill('3');
  await page.locator('#in_winningRank').blur();
  await page.reload();
  await openSettings(page);
  await expect(page.locator('#in_winningRank')).toHaveValue('3');
  await expect.poll(() => page.evaluate(() => window.roulette.getWinnerRange())).toEqual({ start: 2, end: 2 });
  await page.locator('.btn-last-winner').click();
  await page.reload();
  await openSettings(page);
  await expect(page.locator('.btn-last-winner')).toHaveAttribute('aria-pressed', 'true');
  await setNames(page, 'A,B,C,D,E');
  await expect.poll(() => page.evaluate(() => window.roulette.getWinnerRange())).toEqual({ start: 4, end: 4 });
});

test('a winner range chosen with an empty roster survives reload', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);
  await setNames(page, '');
  await page.locator('.btn-multi-winner').click();
  await page.locator('#in_rangeStart').fill('4');
  await page.locator('#in_rangeStart').blur();
  await page.locator('#in_rangeEnd').fill('6');
  await page.locator('#in_rangeEnd').blur();
  await page.reload();
  await openSettings(page);
  await expect(page.locator('#in_rangeStart')).toHaveValue('4');
  await expect(page.locator('#in_rangeEnd')).toHaveValue('6');
  await setNames(page, 'A,B,C,D,E,F');
  await expect.poll(() => page.evaluate(() => window.roulette.getWinnerRange())).toEqual({ start: 3, end: 5 });
});

test('the first join honors remembered QR, photo and round preferences without starting a room on load', async ({
  page,
  context,
}) => {
  await page.goto('/');
  await openSettings(page);
  await page.locator('#settings-tabs-tab-sharing').click();
  await page.locator('#chkSharedRoom').check();
  await page.locator('#round-entry-policy').selectOption('pause');
  await expect(page.locator('#round-entry-policy')).toHaveValue('pause');
  await page.locator('#qr-entries').click();
  await expect(page.locator('#qr-entries')).not.toBeChecked();
  await page.locator('#show-member-photos').uncheck();
  await expect(page.locator('.shared-room-code')).toHaveCount(0);
  await page.locator('#chkSharedRoom').uncheck();
  await expect(page.locator('#in_names')).toBeEditable();
  await page.close();
  const next = await context.newPage();
  const creations = [];
  next.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname === '/api/rooms') creations.push(url);
  });
  await next.goto('/');
  await openSettings(next);
  await next.locator('#settings-tabs-tab-sharing').click();
  await expect(next.locator('#chkSharedRoom')).not.toBeChecked();
  expect(creations).toHaveLength(0);
  await next.locator('#chkSharedRoom').check();
  await expect(next.locator('#round-entry-policy')).toHaveValue('pause');
  await expect(next.locator('#qr-entries')).not.toBeChecked();
  await expect(next.locator('#show-member-photos')).not.toBeChecked();
  await expect(next.locator('.shared-room-code')).toHaveCount(0);
  expect(creations[0].searchParams.get('qr')).toBe('closed');
  expect(creations[0].searchParams.get('entries')).toBe('pause');
  await next.locator('#settings-tabs-tab-broadcast').click();
  await next.locator('#chkBroadcast').check();
  await next.locator('.broadcast-x').click();
  await next.locator('#settings-tabs-tab-sharing').click();
  await next.locator('#chkSharedRoom').uncheck();
  await expect(next.locator('#qr-entries')).toHaveCount(0);
  await next.locator('#chkSharedRoom').check();
  await expect(next.locator('#qr-entries')).not.toBeChecked();
  await next.locator('#qr-entries').click();
  await expect(next.locator('#qr-entries')).toBeChecked();
  await expect(next.locator('.shared-room-code')).toBeVisible();
});
