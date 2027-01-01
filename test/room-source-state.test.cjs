const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { sourcePanel, modeAfterToggle } = load('src/room/client/sourceState.ts');
const sources = ['sharing', 'broadcast'];
const modes = ['standby', 'sharing', 'broadcast', 'both'];
const includes = (mode, source) => mode === source || mode === 'both';

test('every source toggle changes only that admission channel', () => {
  for (const mode of modes)
    for (const source of sources)
      for (const enabled of [true, false]) {
        const target = modeAfterToggle(mode, source, enabled);
        for (const channel of sources)
          assert.equal(includes(target, channel), channel === source ? enabled : includes(mode, channel));
      }
});

test('restored broadcast requires an explicit start while QR stays usable', () => {
  const host = { mode: 'both', restoredHost: true, connection: 'connected', pendingMode: null, hasHost: true };
  const qr = sourcePanel({ ...host, source: 'sharing' });
  assert.ok(qr.active && qr.checked && !qr.waiting);
  const broadcast = sourcePanel({ ...host, source: 'broadcast' });
  assert.ok(!broadcast.active && !broadcast.checked && broadcast.waiting && !broadcast.showIntegrations);
});

test('starting, reconnecting and disabled broadcast panels preserve the original visibility rules', () => {
  for (const source of sources)
    for (const mode of [undefined, ...modes])
      for (const pendingMode of [null, ...modes]) {
        for (const connection of ['idle', 'connecting', 'connected', 'reconnecting', 'closed', 'error']) {
          for (const restoredHost of [true, false])
            for (const hasHost of [true, false]) {
              const panel = sourcePanel({ source, mode, pendingMode, connection, restoredHost, hasHost });
              const enabled = includes(mode, source);
              const waiting = source === 'broadcast' && enabled && restoredHost;
              const starting = source === 'broadcast' && (!enabled || waiting) && includes(pendingMode, source);
              const online = !hasHost || (mode !== undefined && connection === 'connected');
              assert.equal(panel.unavailable, !online);
              assert.equal(panel.checked, !waiting && includes(pendingMode ?? mode, source));
              assert.equal(panel.starting, starting);
              assert.equal(
                panel.showIntegrations,
                starting || (source === 'broadcast' && enabled && !waiting && (online || connection === 'reconnecting'))
              );
            }
        }
      }
});
