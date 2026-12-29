const assert = require('node:assert/strict');
const { test } = require('node:test');
const { assetHeaders, findStaleReference, securityHeaders } = require('../scripts/asset-manifest.cjs');

const paths = new Set(['index.html', 'assets', 'assets/manifest.webmanifest', 'game.1234abcd.js', 'ui.5678abcd.css']);

test('a cached entry must reference the active upload even if old files still exist on disk', () => {
  const entry = '<link href=/ui.5678abcd.css><script type=module src=/game.1234abcd.js></script>';
  assert.equal(findStaleReference(entry, paths), undefined);
  assert.equal(findStaleReference(entry.replace('1234abcd', '76543210'), paths), 'game.76543210.js');
  assert.equal(findStaleReference('{"imports":{"a":"/app.aaaaaaaa.js"}}', paths), 'app.aaaaaaaa.js');
  assert.equal(findStaleReference('{"icons":[{"src":"/icon.1234abcd.png"}]}', paths), 'icon.1234abcd.png');
  assert.equal(findStaleReference("<link href='/assets/manifest.webmanifest'>", paths), undefined);
  assert.equal(findStaleReference('<script src="https://example.org/other.1234abcd.js">', paths), undefined);
});

test('long-lived caching is restricted to exact versioned asset paths in the current upload', () => {
  const rule = '  Cache-Control: public, max-age=31536000, immutable\n';
  assert.equal(assetHeaders(paths), `/game.1234abcd.js\n${rule}\n/ui.5678abcd.css\n${rule}`);
});

test('static CSP trusts only the built import map, local scripts and WebAssembly', () => {
  const map = '{"imports":{"a":"/app.aaaaaaaa.js"}}';
  const source = `<script type=importmap>${map}</script><script>alert(1)</script>`;
  const headers = securityHeaders(source);
  const digest = require('node:crypto').createHash('sha256').update(map).digest('base64');
  const scripts = headers.match(/script-src [^;]+/)[0];
  assert.equal(scripts, `script-src 'self' 'wasm-unsafe-eval' 'sha256-${digest}'`);
  assert.match(headers, /connect-src 'self'/);
  assert.match(headers, /frame-ancestors 'none'/);
  assert.ok(!securityHeaders(source.replace('aaaaaaaa', 'bbbbbbbb')).includes(digest));
});
