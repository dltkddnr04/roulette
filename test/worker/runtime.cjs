const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { parseConfigFileTextToJson } = require('typescript');

// Use the same workerd and bundler as the deployment CLI. All outbound traffic
// goes to another local Worker. The real app has no testing bindings or routes.
const wrangler = createRequire(require.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = wrangler('miniflare');
const { buildSync } = wrangler('esbuild');
const site = 'https://roulette.example';

function buildWorker(config) {
  const bundle = buildSync({
    entryPoints: [config.main],
    format: 'esm',
    platform: 'neutral',
    external: ['cloudflare:workers'],
    mainFields: ['module', 'main'],
    keepNames: config.keep_names ?? true,
    minify: config.minify ?? false,
    bundle: true,
    write: false,
    metafile: true,
  });
  const experiments = path.resolve('experiments') + path.sep;
  for (const input of Object.keys(bundle.metafile.inputs)) {
    if (path.resolve(input).startsWith(experiments)) throw new Error(`Experiment in Worker build: ${input}`);
  }
  return bundle.outputFiles[0].text;
}

function runtime(port, { soop = false } = {}) {
  const configPath = 'wrangler.jsonc';
  const { config } = parseConfigFileTextToJson(configPath, readFileSync(configPath, 'utf8'));
  // CI also exercises the exact artifact emitted by Wrangler's dry run.
  const script = process.env.ROOM_WORKER_BUNDLE
    ? readFileSync(process.env.ROOM_WORKER_BUNDLE, 'utf8')
    : buildWorker(config);
  const options = {
    modules: true,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
  };
  const assets = port
    ? {
        assets: {
          directory: path.resolve(config.assets.directory),
          binding: config.assets.binding,
          run_worker_first: config.assets.run_worker_first,
          routerConfig: { has_user_worker: true },
          assetConfig: { not_found_handling: config.assets.not_found_handling },
        },
      }
    : {};
  return new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port,
      workers: [
        {
          ...options,
          ...assets,
          name: 'rooms',
          script,
          outboundService: 'mock',
          durableObjects: {
            ROOMS: { className: 'RoomDurableObject', useSQLite: true },
            BROADCAST_VAULT: { className: 'BroadcastVault', useSQLite: true },
          },
          bindings: {
            BROADCAST_ORIGIN: site,
            TWITCH_CLIENT_ID: 'twitchExample',
            CHZZK_CLIENT_ID: 'chzzkExample',
            CHZZK_CLIENT_SECRET: 'chzzkMockSecret',
            ...(soop && { SOOP_CLIENT_ID: 'soopExample', SOOP_CLIENT_SECRET: 'soopMockSecret' }),
          },
        },
        {
          ...options,
          name: 'mock',
          routes: ['127.0.0.1/api/__fixture__/*'],
          script: readFileSync(path.resolve(__dirname, 'mock-provider.mjs'), 'utf8'),
          durableObjects: { FAKES: { className: 'MockProvider', useSQLite: true } },
        },
      ],
    })
  );
}

module.exports = { runtime, site };

if (require.main === module) {
  const mf = runtime(8789, { soop: true });
  const close = () => mf.dispose().then(() => process.exit(0));
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  mf.ready.then((url) => console.log(`Local room and mock providers at ${url}`));
}
