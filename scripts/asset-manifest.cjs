const { createHash } = require('node:crypto');
const versioned = /^[a-zA-Z0-9_./-]+\.[a-f0-9]{8}\.(js|css|wasm|svg|png)$/;

function findStaleReference(source, paths) {
  // Parcel emits root-relative URLs in minified HTML, the import map and
  // the web app manifest. Only check paths owned by this build.
  for (const [, name] of source.matchAll(/["'=]\/([\w./-]+)(?=["'\s>?#]|$)/g)) {
    if ((versioned.test(name) || name.endsWith('.webmanifest')) && !paths.has(name)) return name;
  }
}

// Allow Parcel's generated import map by content, with no general inline
// script execution. Box2D needs WebAssembly and the editor sets inline styles.
function securityHeaders(html) {
  const maps = Array.from(
    html.matchAll(/<script\s+type=["']?importmap["']?[^>]*>([\s\S]*?)<\/script>/gi),
    ([, content]) => `'sha256-${createHash('sha256').update(content.replace(/\r\n?/g, '\n')).digest('base64')}'`
  );
  const policy = [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "form-action 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${maps.join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "worker-src 'self'",
    "connect-src 'self' wss://eventsub.wss.twitch.tv wss://*.nchat.naver.com wss://ws.toon.at" +
      (process.argv.includes('--test-provider-ws') ? ' ws://127.0.0.1:8789' : ''),
  ].join('; ');
  return [
    '/*',
    `  Content-Security-Policy: ${policy}`,
    '  Referrer-Policy: same-origin',
    '  X-Content-Type-Options: nosniff',
    '',
  ].join('\n');
}

function assetHeaders(paths) {
  // A wildcard could also cache SPA fallbacks or the unversioned entry page.
  return [...paths]
    .filter((name) => versioned.test(name))
    .sort()
    .map((name) => `/${name}\n  Cache-Control: public, max-age=31536000, immutable\n`)
    .join('\n');
}

module.exports = { assetHeaders, findStaleReference, securityHeaders };
