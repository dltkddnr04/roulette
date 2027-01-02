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
    command: 'pnpm run build --dist-dir .wrangler/test-dist --test-provider-ws && node test/worker/runtime.cjs',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 90000,
  },
});
