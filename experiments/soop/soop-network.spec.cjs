const { expect, test } = require('@playwright/test');
const { loadTypeScriptModule } = require('../../test/load-typescript.cjs');
const { SOOP_SDK_CSP } = loadTypeScriptModule('experiments/soop/soopStream.ts');

// Test the browser's own policy. HTTP request interception alone does not
// establish whether a WebSocket is permitted. Never contact SOOP in CI.
test('SOOP bootstrap permits only the expected nonstandard WSS ports and path', async ({ context, page }) => {
  await context.setOffline(true);
  await page.route('https://room.example/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>Policy test</title>',
      headers: { 'Content-Security-Policy': SOOP_SDK_CSP.replaceAll('sooplive.com', 'soop.invalid') },
    })
  );
  await page.goto('https://room.example/');
  const rejected = await page.evaluate(async () => {
    const node = 'wss://chat-c000020c.soop.invalid';
    const allowed = [8001, 8041, 8061, 9001].map((port) => `${node}:${port}/Websocket/demo`);
    const denied = [`${node}:8042/Websocket/demo`, `${node}:9001/other`];
    async function check(address) {
      let blocked = false;
      const violation = (event) => {
        if (event.effectiveDirective === 'connect-src' && new URL(event.blockedURI).port === new URL(address).port)
          blocked = true;
      };
      document.addEventListener('securitypolicyviolation', violation);
      try {
        const socket = new WebSocket(address, 'chat');
        await new Promise((resolve) => {
          socket.onclose = socket.onerror = resolve;
        });
        // Policy reports and WebSocket errors use different browser task queues.
        await new Promise((resolve) => requestAnimationFrame(resolve));
      } catch (error) {
        // WebKit can reject the constructor synchronously.
        if (error.name !== 'SecurityError') throw error;
        blocked = true;
      } finally {
        document.removeEventListener('securitypolicyviolation', violation);
      }
      return blocked;
    }
    return [...(await Promise.all(allowed.map(check))), ...(await Promise.all(denied.map(check)))];
  });
  expect(rejected).toEqual([false, false, false, false, true, true]);
});
