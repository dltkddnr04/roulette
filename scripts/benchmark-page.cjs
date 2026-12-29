const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { chromium, webkit } = require('@playwright/test');

const profiles = {
  desktop: { browser: chromium, viewport: { width: 1365, height: 850 }, deviceScaleFactor: 1 },
  retina: { browser: chromium, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
  mobile: {
    browser: webkit,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
};

async function withBuild(directory, profile, launchOptions, run) {
  const root = resolve(directory);
  assert.ok(existsSync(join(root, 'index.html')), `Build first. No index.html in ${root}`);
  assert.ok(Object.hasOwn(profiles, profile), 'Choose desktop, retina or mobile');
  const { browser: engine, ...settings } = profiles[profile];
  const browser = await engine.launch(launchOptions);
  try {
    const page = await browser.newPage({ ...settings, locale: 'ko-KR' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost') return route.abort();
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^(assets\/)?[A-Za-z0-9_.-]+$/.test(name) || !existsSync(join(root, name)))
        return route.fulfill({ status: 404 });
      return route.fulfill({ path: join(root, name) });
    });
    await page.goto('http://localhost/');
    await page.waitForFunction(() => window.roulette?.isReady && window.roulette.getCount() === 6);
    const result = await run(page);
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await browser.close();
  }
}

module.exports = { withBuild };
