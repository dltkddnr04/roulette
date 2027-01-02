const { test, expect } = require('@playwright/test');
const events = require('../worker/frames.cjs');

async function visibility(page, hidden) {
  await page.evaluate((next) => {
    window.fixtureHidden = next;
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function fixture(page, data = {}) {
  const response = await page.request.post('/api/__fixture__/events', { data });
  expect(response.ok()).toBe(true);
  if (!data.source) return response.json();
}

test('visibility handoff keeps one donation authority while provider sockets overlap', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.fixtureHidden === true });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (window.fixtureHidden ? 'hidden' : 'visible'),
    });
  });
  await page.goto('/');
  await expect(page.locator('#in_names, .participant-roster')).toBeVisible();
  const toggle = page.locator('.btn-toggle-settings');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await page.locator('#settings-tabs-tab-broadcast').click();
  await page.locator('#chkBroadcast').check();
  const dialog = page.locator('dialog.broadcast');
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-provider=toonation]').click();
  await dialog.locator('input[type=password]').fill(events.overlay);
  await dialog.locator('.broadcast-connect').click();
  await expect(dialog.locator('output')).toHaveText('연결됨');
  await dialog.getByRole('button', { name: '금액당', exact: true }).click();
  await page.locator('.broadcast-x').click();
  const legs = async () => (await fixture(page)).legs.toonation ?? [];
  const count = () => page.evaluate(() => window.roulette.getCount());
  await expect.poll(legs).toHaveLength(1);
  const [browserLeg] = await legs();
  await visibility(page, true);
  await expect.poll(legs).toHaveLength(2);
  const overlapping = await legs();
  expect(overlapping).toContain(browserLeg);
  const identified = events.gift('hybrid-receipt', 'Moon', 4200);
  await fixture(page, { source: 'toonation', frames: [identified, identified] });
  await expect.poll(count).toBe(4);
  // The two sockets may each deliver an alert without a provider receipt.
  // Only the currently authoritative leg may admit such an alert.
  const unidentified = events.gift(undefined, 'NoReceipt', 1000);
  await fixture(page, { source: 'toonation', frames: [unidentified] });
  await expect.poll(count).toBe(5);
  await page.waitForTimeout(1000);
  expect(await count()).toBe(5);
  await visibility(page, false);
  await expect.poll(legs).toEqual([browserLeg]);
  // Rapid transitions must leave the browser connected and able to deliver.
  await visibility(page, true);
  await visibility(page, false);
  await expect.poll(legs).toEqual([browserLeg]);
  await fixture(page, { source: 'toonation', frames: [identified, events.gift('after-handoff', 'Next', 1000)] });
  await expect.poll(count).toBe(6);
});
