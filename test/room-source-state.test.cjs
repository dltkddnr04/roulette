const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { sourcePanel, modeAfterToggle, participantControls, sameGameRoster } = load('src/room/client/sourceState.ts');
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

test('start, shuffle and editing use the same lock and roster rules across local and hosted sessions', () => {
  for (const round of [undefined, 'scheduled', 'running', 'finished', 'cancelled']) {
    for (let flags = 0; flags < 128; flags++) {
      const [creating, pending, preparing, hosting, connected, hasRoster, localReady] = Array.from(
        { length: 7 },
        (_, index) => !!(flags & (1 << index))
      );
      const result = participantControls({
        creating,
        pendingMode: pending ? 'broadcast' : null,
        preparing,
        round,
        hosting,
        connected,
        hasRoster,
        localReady,
      });
      const locked = creating || pending || preparing || round === 'scheduled' || round === 'running';
      assert.equal(result.locked, locked);
      assert.equal(result.rosterLocked, locked || !connected);
      assert.equal(result.editor.readOnly, creating || hosting);
      assert.equal(result.editor.shuffleDisabled, locked || (hosting && (!connected || !hasRoster)));
      assert.equal(result.editor.startDisabled, locked || (hosting ? !connected || !hasRoster : !localReady));
    }
  }
});

test('an equivalent roster skips the preview rebuild even when the server refreshed its metadata', () => {
  const a = { participantId: 'p1', displayName: 'A', order: 0, joinedAt: 1 };
  const b = { participantId: 'p2', displayName: 'B', order: 1, joinedAt: 2, marbles: 3, source: 'twitch' };
  assert.ok(!sameGameRoster(null, []));
  assert.ok(sameGameRoster([a, b], [{ ...a, joinedAt: 2, marbles: 1 }, { ...b }]));
  for (const roster of [
    [b, a],
    [a],
    [a, { ...b, marbles: 4 }],
    [a, { ...b, order: 2 }],
    [a, { ...b, displayName: 'A' }],
    [a, { ...b, participantId: 'p3' }],
  ]) {
    assert.ok(!sameGameRoster([a, b], roster));
  }
});
