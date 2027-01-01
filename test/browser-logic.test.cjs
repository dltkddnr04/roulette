const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');

const { setLocale, translate } = loadTypeScriptModule('src/localization.ts');
const { platforms } = loadTypeScriptModule('src/broadcast/platforms.ts');
const { broadcastBadge } = loadTypeScriptModule('src/components/settings/broadcastBadge.ts');
const { VideoRecorder } = loadTypeScriptModule('src/utils/videoRecorder.ts');
const { participantInputError, getSimulationParticipantSetup } = loadTypeScriptModule('src/utils/participants.ts');

function install(t, target, key, value) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(target, key, original);
    else delete target[key];
  });
}

test('platform badges choose the higher contrast text color from full sRGB colors', () => {
  for (const { badgeColor } of Object.values(platforms)) assert.match(badgeColor, /^#[a-f0-9]{6}$/i);
  for (const backgroundColor of ['#000000', '#0000FF', '#757575']) {
    assert.deepEqual(broadcastBadge(backgroundColor), { backgroundColor, color: '#fff' });
  }
  for (const backgroundColor of ['#ffffff', '#ff0000', '#767676']) {
    assert.deepEqual(broadcastBadge(backgroundColor), { backgroundColor, color: '#000' });
  }
});

test('translated text does not depend on DOM mutations or inherited keys', () => {
  setLocale('KO-kr');
  assert.equal(translate('Start'), '시작');
  assert.equal(translate('Sharing'), '공유');
  assert.equal(translate('constructor'), 'constructor');
  assert.equal(translate('custom title'), 'custom title');
  setLocale('unknown');
  assert.equal(translate('Start'), 'Start');
  assert.equal(translate('Yoru ni Kakeru'), 'Into The Night (by item4)');
});

test('invalid input cannot silently drop a participant or exceed the marble limit', () => {
  for (const names of [['A', 'B*0'], ['A*1000', 'C'], ['A/2.5'], ['A*9/0']]) {
    assert.ok(participantInputError(names));
    assert.equal(getSimulationParticipantSetup(names), null);
  }
  const names = ['A*999/2', 'B'];
  assert.equal(participantInputError(names), null);
  assert.deepEqual(getSimulationParticipantSetup(names), {
    totalCount: 1000,
    participants: [
      { name: 'A', count: 999, weight: 1.1 },
      { name: 'B', count: 1, weight: 0.1 },
    ],
  });
});

test('marble skins load on demand, deduplicate aliases, and handle prototype names', (t) => {
  const images = [];
  install(
    t,
    globalThis,
    'Image',
    class {
      constructor() {
        images.push(this);
      }
    }
  );
  const { RouletteRenderer } = loadTypeScriptModule('src/rouletteRenderer.ts');
  const renderer = new RouletteRenderer();
  for (const name of ['__proto__', 'toString', 'constructor', 'Alice'])
    assert.equal(renderer.getMarbleImage(name), undefined);
  assert.equal(images.length, 0);
  assert.equal(renderer.getMarbleImage('꽉변'), undefined);
  assert.equal(renderer.getMarbleImage('꽉 변호사'), undefined);
  assert.equal(images.length, 1);
  images[0].onload();
  assert.equal(renderer.getMarbleImage('꽉변호사'), images[0]);
});

function mockRecording(t) {
  const tracks = [],
    recorders = [],
    blobs = [],
    downloads = [],
    revocations = [];
  const canvas = {
    captureStream() {
      const track = {
        stops: 0,
        stop() {
          this.stops++;
        },
      };
      tracks.push(track);
      return { getTracks: () => [track] };
    },
  };
  class Recorder {
    static isTypeSupported(type) {
      return type === 'video/mp4';
    }
    constructor(_stream, options) {
      this.mimeType = options.mimeType;
      recorders.push(this);
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
    }
  }
  install(t, globalThis, 'MediaRecorder', Recorder);
  install(t, URL, 'createObjectURL', (blob) => {
    blobs.push(blob);
    return 'blob:test';
  });
  install(t, URL, 'revokeObjectURL', (url) => revocations.push(url));
  install(t, globalThis, 'document', {
    createElement: () => ({
      click() {
        downloads.push(this.download);
      },
    }),
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { canvas, Recorder, tracks, recorders, blobs, downloads, revocations };
}

test('recording owns its stream and chunks even when the last stop event arrives late', async (t) => {
  const { canvas, tracks, recorders, blobs, downloads, revocations } = mockRecording(t);
  const video = new VideoRecorder(canvas);
  assert.equal(tracks.length, 0);
  const first = video.start();
  const duplicate = video.start();
  assert.equal(recorders.length, 1);
  recorders[0].onstart();
  await Promise.all([first, duplicate]);
  video.stop();
  assert.equal(tracks[0].stops, 1);
  const second = video.start();
  recorders[1].onstart();
  await second;
  recorders[1].ondataavailable({ data: new Blob(['second']) });
  recorders[0].ondataavailable({ data: new Blob(['first']) });
  recorders[0].onstop();
  assert.equal(video.isRecording, true);
  video.stop();
  video.stop();
  recorders[1].onstop();
  assert.deepEqual(await Promise.all(blobs.map((blob) => blob.text())), ['first', 'second']);
  assert.equal(downloads.length, 2);
  assert.ok(downloads.every((filename) => filename.endsWith('.mp4')));
  t.mock.timers.tick(1000);
  assert.equal(revocations.length, 2);
  assert.deepEqual(
    tracks.map((track) => track.stops),
    [1, 1]
  );
});

test('unsupported, failed and empty recordings do not retain tracks or download files', async (t) => {
  const { canvas, tracks, recorders, downloads, Recorder } = mockRecording(t);
  const video = new VideoRecorder(canvas);
  globalThis.MediaRecorder = undefined;
  await assert.rejects(video.start(), /not supported/);
  assert.equal(tracks.length, 0);
  globalThis.MediaRecorder = class {
    constructor() {
      throw new Error('constructor failed');
    }
  };
  await assert.rejects(video.start(), /constructor failed/);
  globalThis.MediaRecorder = class extends Recorder {
    start() {
      throw new Error('start failed');
    }
  };
  await assert.rejects(video.start(), /start failed/);
  globalThis.MediaRecorder = Recorder;
  const failed = video.start();
  recorders[1].onerror();
  recorders[1].onstop();
  await assert.rejects(failed, /recording failed/);
  const stopped = video.start();
  video.stop();
  recorders[2].onstop();
  await assert.rejects(stopped, /before it started/);
  assert.deepEqual(
    tracks.map((track) => track.stops),
    [1, 1, 1, 1]
  );
  assert.equal(downloads.length, 0);
});

test('a recording error after startup reports once and discards the partial file', async (t) => {
  const { canvas, tracks, recorders, downloads } = mockRecording(t);
  let errors = 0;
  const video = new VideoRecorder(canvas, () => {
    errors++;
  });
  const starting = video.start();
  const recorder = recorders[0];
  recorder.onstart();
  await starting;
  recorder.ondataavailable({ data: new Blob(['partial']) });
  recorder.onerror();
  recorder.onerror();
  recorder.onstop();
  assert.equal(errors, 1);
  assert.equal(tracks[0].stops, 1);
  assert.equal(downloads.length, 0);
  assert.equal(video.isRecording, false);
});

function sponsorEnvironment(t) {
  const { IDBFactory } = require('fake-indexeddb');
  const { SponsorManager } = loadTypeScriptModule('src/sponsorStore.ts');
  const settings = new Map();
  const images = [];
  const live = new Set();
  install(t, globalThis, 'indexedDB', new IDBFactory());
  install(t, globalThis, 'window', {
    localStorage: { getItem: (key) => settings.get(key), setItem: (key, value) => settings.set(key, value) },
  });
  install(
    t,
    globalThis,
    'Image',
    class extends EventTarget {
      constructor() {
        super();
        images.push(this);
      }
      removeAttribute(name) {
        assert.equal(name, 'src');
        delete this.src;
      }
    }
  );
  install(t, URL, 'createObjectURL', () => {
    const url = `blob:mock${images.length}`;
    live.add(url);
    return url;
  });
  install(t, URL, 'revokeObjectURL', (url) => assert.ok(live.delete(url)));
  return { SponsorManager, images, live, settings };
}

test('sponsors decode only the active selection and release URLs on disable and replacement', async (t) => {
  const { SponsorManager, images, live } = sponsorEnvironment(t);
  const original = new SponsorManager();
  const one = await original.addAsset(new File(['A'], 'A.png', { type: 'image/png' }));
  const two = await original.addAsset(new File(['B'], 'B.png', { type: 'image/png' }));
  const manager = new SponsorManager();
  const state = await manager.getState();
  assert.equal(state.selectedAssetId, one.id);
  assert.equal(state.assets.length, 2);
  assert.equal(images.length, 0);
  const waitImage = async (count) => {
    for (let i = 0; images.length < count && i < 60; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(images.length, count);
  };
  const enabling = manager.setEnabled(true);
  await waitImage(1);
  const selecting = manager.selectAsset(two.id);
  await waitImage(2);
  assert.equal(images[0].src, undefined);
  assert.equal(live.size, 1);
  images[1].dispatchEvent(new Event('load'));
  await selecting;
  images[0].dispatchEvent(new Event('load'));
  await enabling;
  assert.equal(manager.renderImage, images[1]);
  await manager.setEnabled(false);
  assert.equal(manager.renderImage, null);
  assert.equal(live.size, 0);
  const loading = manager.setEnabled(true);
  await waitImage(3);
  await manager.deleteAsset(two.id);
  assert.equal(images[2].src, undefined);
  images[2].dispatchEvent(new Event('load'));
  await loading;
  assert.equal((await manager.getState()).selectedAssetId, null);
  assert.equal(manager.renderImage, null);
  assert.equal(live.size, 0);
});

test('a storage failure on startup does not wipe the saved sponsor selection', async (t) => {
  const { SponsorManager, settings } = sponsorEnvironment(t);
  const saved = JSON.stringify({ enabled: true, selectedAssetId: 'saved' });
  settings.set('mbr_sponsor_settings', saved);
  globalThis.indexedDB = undefined;
  install(t, console, 'warn', () => {});
  const manager = new SponsorManager();
  assert.equal((await manager.getState()).selectedAssetId, 'saved');
  assert.equal(settings.get('mbr_sponsor_settings'), saved);
  assert.equal(manager.renderImage, null);
});

test('sponsor storage can read images after a Blob write falls back to bytes', async (t) => {
  const { SponsorManager, images } = sponsorEnvironment(t);
  const { IDBObjectStore } = require('fake-indexeddb');
  const put = IDBObjectStore.prototype.put;
  install(t, IDBObjectStore.prototype, 'put', function (asset) {
    if (asset.blob) throw new DOMException('Blob unavailable', 'DataCloneError');
    return put.call(this, asset);
  });
  const first = new SponsorManager();
  const { id } = await first.addAsset(new File(['binary data'], 'logo.png', { type: 'image/png' }));
  const reloaded = new SponsorManager();
  const state = await reloaded.getState();
  assert.equal(state.selectedAssetId, id);
  assert.equal(images.length, 0);
  const asset = await reloaded.storage.getAsset(id);
  assert.equal(asset.blob.type, 'image/png');
  assert.equal(await asset.blob.text(), 'binary data');
  assert.equal('bytes' in asset, false);
  assert.equal('bytes' in state.assets[0], false);
});

test('an unused sponsor manager does not open storage, and an enabled one reads only its selection', async (t) => {
  const { SponsorManager, images, settings } = sponsorEnvironment(t);
  const { IDBObjectStore } = require('fake-indexeddb');
  const getAll = IDBObjectStore.prototype.getAll;
  const get = IDBObjectStore.prototype.get;
  const calls = [];
  install(t, IDBObjectStore.prototype, 'getAll', function (...args) {
    calls.push('all');
    return getAll.apply(this, args);
  });
  install(t, IDBObjectStore.prototype, 'get', function (...args) {
    calls.push('single');
    return get.apply(this, args);
  });
  const open = indexedDB.open.bind(indexedDB);
  let opens = 0;
  install(t, indexedDB, 'open', (...args) => {
    opens++;
    return open(...args);
  });
  const manager = new SponsorManager();
  await manager.readyPromise;
  assert.equal(opens, 0);
  const asset = await manager.addAsset(new File(['test'], 'test.png', { type: 'image/png' }));
  assert.equal(opens, 1);
  settings.set('mbr_sponsor_settings', JSON.stringify({ enabled: true, selectedAssetId: asset.id }));
  calls.length = 0;
  const enabled = new SponsorManager();
  for (let i = 0; i < 60 && images.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(images.length, 1);
  images[0].dispatchEvent(new Event('load'));
  await enabled.readyPromise;
  assert.equal(enabled.renderImage, images[0]);
  assert.equal(opens, 2);
  assert.deepEqual(calls, ['single']);
  await Promise.all([enabled.getState(), enabled.getState()]);
  assert.deepEqual(calls, ['single', 'all']);
  await enabled.setEnabled(false);
});

test('entity bloom and viewport clipping use the same backing-pixel scale', () => {
  const { RouletteRenderer } = loadTypeScriptModule('src/rouletteRenderer.ts');
  const { Themes } = loadTypeScriptModule('src/data/constants.ts');
  const shape = { type: 'box', halfWidth: 0.1, halfHeight: 0.1, rotation: 0 };
  const entities = [5, 11.3, 14].map((x) => ({ shape, x, y: 0, angle: 0 }));
  for (const scale of [0.5, 1, 2, 3]) {
    for (const theme of [Themes.dark, Themes.light]) {
      const blurs = [];
      const ctx = {
        lineWidth: 0.01,
        save() {},
        restore() {},
        translate() {},
        rotate() {},
        strokeRect() {},
        fillRect() {
          blurs.push(this.shadowBlur);
        },
      };
      RouletteRenderer.prototype.renderEntities.call(
        { ctx, _theme: theme, _logicalToPhysicalScale: scale },
        { camera: { x: 0, y: 0, zoom: 1 }, size: { x: 600, y: 400 }, entities }
      );
      const radius = theme.entity.box.bloomRadius * scale;
      assert.deepEqual(blurs, theme === Themes.dark ? [radius, radius] : [0]);
    }
  }
});

test('a winding wall is culled only when every segment misses the view and its glow', () => {
  const { RouletteRenderer } = loadTypeScriptModule('src/rouletteRenderer.ts');
  const { Themes } = loadTypeScriptModule('src/data/constants.ts');
  const strokes = [];
  const ctx = {
    lineWidth: 0.1,
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {
      strokes.push(this.strokeStyle);
    },
  };
  const wall = (color, points, angle = 0) => ({
    x: 5,
    y: 10,
    angle,
    shape: { type: 'polyline', color, points },
  });
  const outside = [
    [-20, -20],
    [20, -20],
    [20, 20],
    [-20, 20],
  ];
  const entities = [
    wall('outside', outside),
    wall('crossing', [
      [-20, 0],
      [20, 0],
    ]),
    wall('glow', [
      [-20, -20],
      [11, -20],
      [11, 20],
    ]),
    wall('rotating', outside, 0.25),
  ];
  RouletteRenderer.prototype.renderEntities.call(
    { ctx, _theme: Themes.dark, _logicalToPhysicalScale: 2 },
    { camera: { x: 5, y: 10, zoom: 1 }, size: { x: 600, y: 400 }, entities }
  );
  assert.deepEqual(strokes, ['crossing', 'glow', 'rotating']);
});

test('snapshot memory is bounded and missing or lost canvas contexts fall back to painting', (t) => {
  const { CanvasSnapshot } = loadTypeScriptModule('src/canvasSnapshot.ts');
  const snapshot = new CanvasSnapshot();
  const source = { canvas: { width: 4096, height: 2160 } };
  const buffers = [];
  install(t, globalThis, 'document', {
    createElement() {
      const canvas = new EventTarget();
      buffers.push(canvas);
      canvas.getContext = () => (buffers.length === 1 ? null : { canvas, drawImage() {} });
      return canvas;
    },
  });
  snapshot.capture(source, 'too large');
  snapshot.capture(source, 'outside', { x: -1, y: 0, w: 100, h: 100 });
  assert.equal(buffers.length, 0);
  const crop = { x: 25, y: 36, w: 100, h: 100 };
  snapshot.capture(source, 'unavailable', crop);
  assert.equal(snapshot.draw({}), false);
  snapshot.capture(source, 'ready', crop);
  assert.equal(snapshot.key, 'ready');
  assert.equal(buffers[1].width, crop.w);
  buffers[1].dispatchEvent(new Event('contextlost'));
  assert.equal(snapshot.draw({}), false);
  assert.equal(buffers[1].width, 0);
  snapshot.capture(source, 'new buffer', crop);
  assert.equal(snapshot.key, 'new buffer');
  snapshot.release();
  assert.equal(buffers[2].width, 0);
});

test('a recorder without start or stop acknowledgements releases the round and ignores late events', async (t) => {
  const { canvas, tracks, recorders, downloads } = mockRecording(t);
  const video = new VideoRecorder(canvas);
  const first = video.start();
  const stopped = assert.rejects(first, /before it started/);
  video.stop();
  let completed = false;
  void stopped.then(() => {
    completed = true;
  });
  await new Promise(setImmediate);
  assert.equal(completed, true);
  const second = video.start();
  const timeout = assert.rejects(second, /timed out/);
  t.mock.timers.tick(10001);
  await timeout;
  for (const recorder of recorders) {
    recorder.onstart?.();
    recorder.ondataavailable?.({ data: new Blob(['stale']) });
    recorder.onstop?.();
  }
  assert.deepEqual(
    tracks.map((track) => track.stops),
    [1, 1]
  );
  assert.deepEqual(downloads, []);
  assert.equal(video.isRecording, false);
});

test('a delayed finish timer cannot interrupt a replacement recording', async (t) => {
  const { canvas, tracks, recorders } = mockRecording(t);
  const video = new VideoRecorder(canvas);
  const first = video.start();
  recorders[0].onstart();
  await first;
  video.finishRound();
  t.mock.timers.tick(999);
  assert.equal(video.isRecording, true);
  video.stopFinishingRound();
  const next = video.start();
  recorders[1].onstart();
  await next;
  t.mock.timers.tick(2000);
  assert.deepEqual(
    tracks.map((track) => track.stops),
    [1, 0]
  );
  video.finishRound();
  t.mock.timers.tick(1000);
  assert.deepEqual(
    tracks.map((track) => track.stops),
    [1, 1]
  );
});

test('a recorder stop exception cannot abort roulette teardown or release a track twice', async (t) => {
  const { canvas, tracks, recorders, downloads } = mockRecording(t);
  let failures = 0;
  const video = new VideoRecorder(canvas, () => failures++);
  const recording = video.start();
  recorders[0].onstart();
  await recording;
  recorders[0].stop = () => {
    throw new Error('already closing');
  };
  assert.doesNotThrow(() => video.stop());
  video.stop();
  recorders[0].ondataavailable?.({ data: new Blob(['stale']) });
  recorders[0].onstop?.();
  assert.equal(failures, 1);
  assert.equal(tracks[0].stops, 1);
  assert.deepEqual(downloads, []);
});
