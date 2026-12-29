const { test, expect } = require('@playwright/test');

test('language selection preserves participant input and survives reload', async ({ page }) => {
  await page.goto('/');
  const picker = page.locator('.language-picker select');
  await expect(picker).toBeVisible();
  const names = page.locator('#in_names');
  await names.fill('Alpha,Beta');
  await picker.selectOption('ja');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(names).toHaveValue('Alpha,Beta');
  await expect(page.getByRole('button', { name: '開始', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(picker).toHaveValue('ja');
  await picker.selectOption('ko');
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
  await page.locator('.language-picker select').selectOption('en');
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

test('an active race keeps running and displays its winner in the selected language', async ({ page }) => {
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
  await page.locator('.language-picker select').selectOption('ja');
  expect(await page.evaluate(() => window.roulette.getSeed())).toBe(seed);
  await page.evaluate(() => window.roulette.setSpeed(8));
  await page.waitForFunction(() => window.winnerLabels.includes('当選者'));
  await page.locator('.language-picker select').selectOption('en');
  await page.waitForFunction(() => window.winnerLabels.at(-1) === 'Winner');
  expect(await page.evaluate(() => window.roulette.roundState)).toBe('finished');
});
