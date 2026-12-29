const path = require('node:path');
const { defineConfig } = require('@playwright/test');

const baseURL = 'http://127.0.0.1:8789';
module.exports = defineConfig({
  testDir: './browser',
  testMatch: '**/*.spec.cjs',
  outputDir: '../.wrangler/test-results',
  workers: 1,
  timeout: 90000,
  expect: { timeout: 10000 },
  reporter: 'list',
  use: { baseURL, locale: 'ko-KR', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium', viewport: { width: 1365, height: 850 } } },
    {
      name: 'mobile-webkit',
      use: { browserName: 'webkit', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    },
  ],
  webServer: {
    cwd: path.resolve(__dirname, '..'),
    command:
      'pnpm run build && pnpm exec wrangler dev --local --ip 127.0.0.1 --port 8789 --inspector-port 9239 --persist-to .wrangler/test-state --show-interactive-dev-session=false ' +
      '--var TWITCH_CLIENT_ID:twitchExample --var CHZZK_CLIENT_ID:chzzkExample --var CHZZK_CLIENT_SECRET:chzzkMockSecret ' +
      '--var SOOP_CLIENT_ID:soopExample --var SOOP_CLIENT_SECRET:soopMockSecret',
    env: { WRANGLER_SEND_METRICS: 'false' },
    url: baseURL,
    reuseExistingServer: false,
    timeout: 90000,
  },
});
