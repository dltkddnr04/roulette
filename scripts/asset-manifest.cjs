const versioned = /^[a-zA-Z0-9_./-]+\.[a-f0-9]{8}\.(js|css|wasm|svg|png)$/;

function findStaleReference(source, paths) {
  // Parcel emits root-relative URLs in minified HTML, the import map and
  // the web app manifest. Only check paths owned by this build.
  for (const [, name] of source.matchAll(/["'=]\/([\w./-]+)(?=["'\s>?#]|$)/g)) {
    if ((versioned.test(name) || name.endsWith('.webmanifest')) && !paths.has(name)) return name;
  }
}

function assetHeaders(paths) {
  // A wildcard could also cache SPA fallbacks or the unversioned entry page.
  return [...paths]
    .filter((name) => versioned.test(name))
    .sort()
    .map((name) => `/${name}\n  Cache-Control: public, max-age=31536000, immutable\n`)
    .join('\n');
}

module.exports = { assetHeaders, findStaleReference };
