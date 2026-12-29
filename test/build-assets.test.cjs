const assert = require('node:assert/strict');
const { test } = require('node:test');
const { assetHeaders, findStaleReference } = require('../scripts/asset-manifest.cjs');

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
