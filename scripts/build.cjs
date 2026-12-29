const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join, relative, resolve, sep } = require('node:path');
const { parseArgs } = require('node:util');
const { Parcel } = require('@parcel/core');
const { assetHeaders, findStaleReference } = require('./asset-manifest.cjs');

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
  // Parcel may skip writing an unchanged entry after a separate --no-cache
  // build. A stale script can exist on disk but be excluded from the upload.
  for (const file of files) {
    if (!file.endsWith('.html') && !file.endsWith('.webmanifest')) continue;
    const stale = findStaleReference(readFileSync(file, 'utf8'), paths);
    if (!stale) continue;
    if (shouldDisableCache) throw new Error(`Unpublished asset /${stale} referenced by ${file}`);
    console.warn(`Stale asset reference /${stale}. Rebuilding without the Parcel cache.`);
    return build(true);
  }
  const includes = [...paths].sort().map((name) => `!/${name.replace(/[?*[\]]/g, '\\$&')}`);
  writeFileSync(join(distDir, '.assetsignore'), ['*', ...includes, ''].join('\n'));
  writeFileSync(join(distDir, '_headers'), assetHeaders(paths));
  console.log('Built', files.length, 'files in', buildTime, 'ms at', distDir);
}

build(values['no-cache']).catch((error) => {
  console.error(error.diagnostics ?? error);
  process.exitCode = 1;
});
