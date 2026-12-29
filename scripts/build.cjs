const { existsSync, writeFileSync } = require('node:fs');
const { join, relative, resolve, sep } = require('node:path');
const { parseArgs } = require('node:util');
const { Parcel } = require('@parcel/core');

const { values } = parseArgs({
  options: { 'dist-dir': { type: 'string', default: 'dist' }, 'no-cache': { type: 'boolean' } },
});
const distDir = resolve(values['dist-dir']);

async function build(shouldDisableCache = false) {
  const parcel = new Parcel({
    entries: [resolve('index.html')],
    defaultConfig: require.resolve('@parcel/config-default'),
    mode: 'production',
    env: { NODE_ENV: 'production' },
    shouldPatchConsole: false,
    shouldDisableCache,
    defaultTargetOptions: { distDir, publicUrl: '/', sourceMaps: false, shouldOptimize: true },
  });
  const { bundleGraph, buildTime } = await parcel.run();
  const files = [...new Set(bundleGraph.getBundles().map((bundle) => bundle.filePath))];
  const missing = files.find((file) => !existsSync(file));
  if (missing && !shouldDisableCache) return build(true);
  if (missing || !files.includes(join(distDir, 'index.html'))) throw new Error('Incomplete Parcel build');

  // Keep old local builds intact, but restrict Wrangler to the current bundle
  // graph. An ignored parent directory must be included before its children.
  const paths = new Set();
  for (const file of files) {
    const parts = relative(distDir, file).split(sep);
    if (parts[0] === '..') throw new Error('Unexpected bundle outside the output directory');
    for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join('/'));
  }
  const includes = [...paths].sort().map((name) => `!/${name.replace(/[?*[\]]/g, '\\$&')}`);
  writeFileSync(join(distDir, '.assetsignore'), ['*', ...includes, ''].join('\n'));
  // Match only the current, content-hashed files. A wildcard could also
  // cache SPA fallbacks, stale chunk URLs or the unversioned entry page.
  const headers = [...paths]
    .filter((name) => /^[a-zA-Z0-9_./-]+\.[a-f0-9]{8}\.(js|css|wasm|svg|png)$/.test(name))
    .sort()
    .map((name) => `/${name}\n  Cache-Control: public, max-age=31536000, immutable\n`);
  writeFileSync(join(distDir, '_headers'), headers.join('\n'));
  console.log('Built', files.length, 'files in', buildTime, 'ms at', distDir);
}

build(values['no-cache']).catch((error) => {
  console.error(error.diagnostics ?? error);
  process.exitCode = 1;
});
