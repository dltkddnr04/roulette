const { test, expect } = require('@playwright/test');

async function environmentSettings(page) {
  const toggle = page.locator('.btn-toggle-settings');
  await expect(page.locator('#in_names')).toBeVisible();
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await expect(page.locator('.copyright select')).toHaveCount(0);
  await page.locator('#settings-tabs-tab-environment').click();
  const picker = page.locator('.settings-environment #sltLanguage');
  await expect(picker).toBeVisible();
  return picker;
}

test('language selection preserves participant input and survives reload', async ({ page }) => {
  await page.goto('/');
  const picker = await environmentSettings(page);
  const game = page.locator('#settings-tabs-tab-general');
  await expect(game).toHaveAccessibleName('게임');
  await expect(picker).toHaveAccessibleName('언어');
  await expect(picker.locator('option')).toHaveCount(4);
  const names = page.locator('#in_names');
  await names.fill('Alpha,Beta');
  await picker.selectOption('ja');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(game).toHaveAccessibleName('ゲーム');
  await expect(names).toHaveValue('Alpha,Beta');
  await expect(page.getByRole('button', { name: '開始', exact: true })).toBeVisible();
  await page.reload();
  await environmentSettings(page);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(picker).toHaveValue('ja');
  await picker.selectOption('en');
  await expect(game).toHaveAccessibleName('Game');
  await picker.selectOption('ko');
  await expect(game).toHaveAccessibleName('게임');
  await expect(page.getByRole('button', { name: '시작', exact: true })).toBeVisible();
  await picker.selectOption('auto');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
});

test('only a fresh example roster uses the preferred language', async ({ page }) => {
  await page.goto('/join');
  await page.locator('.language-picker select').selectOption('ja');
  await page.goto('/');
  const names = page.locator('#in_names');
  await expect(names).toHaveValue('スイカ*2,キウイ*2,みかん*2');
  const picker = await environmentSettings(page);
  await picker.selectOption('en');
  await expect(names).toHaveValue('スイカ*2,キウイ*2,みかん*2');
  await page.evaluate(() => localStorage.setItem('mbr_names', 'A*3,B'));
  await page.reload();
  await expect(names).toHaveValue('A*3,B');
  await page.goto('/?names=C,D');
  await expect(names).toHaveValue('C\nD');
});

test('join page language changes preserve form values', async ({ page }) => {
  await page.goto('/join');
  await page.locator('#participant-room-code').fill('ABC123');
  await page.locator('#participant-display-name').fill('Alice');
  await page.locator('.language-picker select').selectOption('ja');
  await expect(page.getByRole('button', { name: '参加', exact: true })).toBeVisible();
  await expect(page.locator('#participant-room-code')).toHaveValue('ABC123');
  await expect(page.locator('#participant-display-name')).toHaveValue('Alice');
});

test('an active race follows language changes in preferences in another tab', async ({ page, context }) => {
  const settings = await context.newPage();
  await settings.goto('/');
  const picker = await environmentSettings(settings);
  await page.bringToFront();
  await page.goto('/');
  await page.waitForFunction(() => window.roulette?.isReady);
  const seed = await page.evaluate(() => {
    window.winnerLabels = [];
    const drawText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      if (['당첨자', '当選者', 'Winner'].includes(text)) window.winnerLabels.push(text);
      return drawText.call(this, text, ...args);
    };
    window.roulette.setSeed(33);
    return window.roulette.getSeed();
  });
  await page.locator('#btnStart').click();
  await page.waitForFunction(() => window.roulette.roundState === 'running');
  await picker.selectOption('ja');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  expect(await page.evaluate(() => window.roulette.getSeed())).toBe(seed);
  await page.evaluate(() => window.roulette.setSpeed(8));
  await page.waitForFunction(() => window.winnerLabels.includes('当選者'));
  await picker.selectOption('en');
  await page.waitForFunction(() => window.winnerLabels.at(-1) === 'Winner');
  expect(await page.evaluate(() => window.roulette.roundState)).toBe('finished');
});
