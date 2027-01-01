const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { MarblePhotos } = loadTypeScriptModule('src/marblePhotos.ts');
const { SponsorManager } = loadTypeScriptModule('src/sponsorStore.ts');

function imageEnvironment(t) {
  const images = [];
  const originalImage = global.Image;
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  const live = new Set();
  global.Image = class extends EventTarget {
    constructor() {
      super();
      images.push(this);
    }
    removeAttribute(name) {
      if (name === 'src') this.src = '';
    }
  };
  URL.createObjectURL = () => {
    live.add('blob:test');
    return 'blob:test';
  };
  URL.revokeObjectURL = (url) => {
    assert.ok(live.delete(url));
  };
  t.after(() => {
    global.Image = originalImage;
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
  });
  return { images, live };
}

test('disposing photos cancels decoding and never requests another page', (t) => {
  const { images } = imageEnvironment(t);
  let pages = 0;
  let redraws = 0;
  const photos = new MarblePhotos(() => {
    redraws++;
  });
  const members = [{ participantId: '1', displayName: 'Alice' }];
  photos.accept(members, [{ participantId: '1', image: 'data:image/png;base64,AA' }], () => {
    pages++;
  });
  const lateLoad = images[0].onload;
  photos.dispose();
  photos.dispose();
  lateLoad();
  photos.accept(members, [], () => {
    pages++;
  });
  assert.equal(images[0].onload, null);
  assert.equal(images[0].src, '');
  assert.equal(pages, 0);
  assert.equal(redraws, 0);
});

test('disposing sponsors prevents a late storage result creating a URL', async (t) => {
  const { images, live } = imageEnvironment(t);
  const manager = new SponsorManager();
  let resolve;
  manager.storage.getAsset = () =>
    new Promise((done) => {
      resolve = done;
    });
  manager.settings = { enabled: true, selectedAssetId: 'a' };
  const loading = manager.loadSelectedImage();
  manager.dispose();
  resolve({ id: 'a', blob: new Blob(['a']) });
  await loading;
  assert.equal(images.length, 0);
  assert.equal(live.size, 0);
  assert.equal(manager.renderImage, null);
});

test('disposing sponsors releases an in-flight image URL and settles its load', async (t) => {
  const { images, live } = imageEnvironment(t);
  const manager = new SponsorManager();
  manager.settings = { enabled: true, selectedAssetId: 'a' };
  const loading = manager.loadSelectedImage({ id: 'a', blob: new Blob(['a']) });
  assert.equal(live.size, 1);
  manager.dispose();
  manager.dispose();
  await loading;
  images[0].dispatchEvent(new Event('load'));
  assert.equal(live.size, 0);
  assert.equal(images[0].src, '');
  assert.equal(manager.renderImage, null);
});

test('switching sponsor images cancels the old decode and only retains the selected URL', async (t) => {
  const { images, live } = imageEnvironment(t);
  const manager = new SponsorManager();
  manager.settings = { enabled: true, selectedAssetId: 'a' };
  const previous = manager.loadSelectedImage({ id: 'a', blob: new Blob(['a']) });
  manager.settings.selectedAssetId = 'b';
  const next = manager.loadSelectedImage({ id: 'b', blob: new Blob(['b']) });
  await previous;
  assert.equal(images[0].src, '');
  images[0].dispatchEvent(new Event('load'));
  assert.equal(manager.renderImage, null);
  images[1].dispatchEvent(new Event('load'));
  await next;
  assert.equal(manager.renderImage, images[1]);
  assert.equal(live.size, 1);
  manager.dispose();
  assert.equal(live.size, 0);
});

test('clearing a roster releases active and queued photo jobs without asking for the old next page', (t) => {
  const { images } = imageEnvironment(t);
  const photos = new MarblePhotos(() => {});
  t.after(() => photos.dispose());
  const members = Array.from({ length: 6 }, (_, index) => ({ participantId: String(index), displayName: `P${index}` }));
  const frames = members.map(({ participantId }) => ({
    participantId,
    image: `data:image/jpeg;base64,old${participantId}`,
  }));
  let requests = 0;
  photos.accept(members, frames, () => requests++);
  assert.equal(images.length, 3);
  const late = images.map((image) => image.onload);
  photos.retain([]);
  for (const image of images) {
    assert.equal(image.src, '');
    assert.equal(image.onload, null);
    assert.equal(image.onerror, null);
  }
  photos.accept(
    members,
    frames.map((frame) => ({ ...frame, image: 'data:image/jpeg;base64,new' }))
  );
  assert.equal(images.length, 6);
  for (const callback of late) callback();
  assert.equal(images.length, 6);
  for (const image of images.slice(3)) image.onerror();
  assert.equal(images.length, 9);
  for (const image of images.slice(6)) image.onerror();
  assert.equal(requests, 0);
});

test('removing one avatar starts the next job, and a failed photo can be delivered again', (t) => {
  const { images } = imageEnvironment(t);
  const photos = new MarblePhotos(() => {});
  t.after(() => photos.dispose());
  const members = ['a', 'b', 'c', 'd'].map((participantId) => ({ participantId, displayName: participantId }));
  const frames = members.map(({ participantId }) => ({ participantId, image: participantId }));
  let pages = 0;
  photos.accept(members, frames, () => pages++);
  const late = images[0].onerror;
  photos.retain(members.slice(1));
  assert.deepEqual(
    images.map((image) => image.src),
    ['', 'b', 'c', 'd']
  );
  images[1].onerror();
  photos.accept(members.slice(1), frames.slice(1, 2));
  assert.equal(images[4].src, 'b');
  late();
  assert.equal(pages, 0);
  for (const image of images.slice(2)) image.onerror();
  assert.equal(pages, 1);
});
