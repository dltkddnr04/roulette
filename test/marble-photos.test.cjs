const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadTypeScriptModule } = require('./load-typescript.cjs');
const { MarblePhotos } = loadTypeScriptModule('src/marblePhotos.ts');

function environment(t) {
  const images = [];
  const canvases = [];
  const urls = new Set();
  const previous = {
    Image: global.Image,
    document: global.document,
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
  };
  global.Image = class {
    constructor() {
      this.naturalWidth = 96;
      this.naturalHeight = 96;
      images.push(this);
    }
    removeAttribute(name) {
      if (name === 'src') this.src = '';
    }
  };
  global.document = {
    createElement() {
      const draws = [];
      const ctx = {
        clearRect() {},
        save() {},
        restore() {},
        beginPath() {},
        arc() {},
        clip() {},
        fillRect() {},
        stroke() {},
        drawImage(...args) {
          draws.push(args);
        },
      };
      const canvas = {
        width: 300,
        height: 150,
        draws,
        getContext: () => ctx,
        toDataURL: () => 'data:image/webp;base64,AA',
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  let seq = 0;
  URL.createObjectURL = () => {
    const url = `blob:${++seq}`;
    urls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => assert.ok(urls.delete(url));
  t.after(() => {
    global.Image = previous.Image;
    global.document = previous.document;
    URL.createObjectURL = previous.create;
    URL.revokeObjectURL = previous.revoke;
  });
  return { images, canvases, urls };
}

test('normalizes a large roster to 256px with one scratch canvas', (t) => {
  const { images, canvases } = environment(t);
  let redraws = 0;
  const photos = new MarblePhotos(() => redraws++);
  t.after(() => photos.dispose());
  const members = Array.from({ length: 1000 }, (_, i) => ({ participantId: String(i), displayName: `P${i}` }));
  photos.accept(
    members,
    members.map(({ participantId }) => ({ participantId, image: 'data:original' }))
  );
  for (let i = 0; i < images.length; i++) {
    images[i].onload(); // Original decode.
    images[i].onload(); // Normalized decode.
  }
  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].width, 256);
  assert.equal(canvases[0].height, 256);
  assert.equal(canvases[0].draws[0].at(-1), 256);
  assert.equal(photos.find('P999'), images[999]);
  assert.equal(redraws, 1000);
  photos.show(false);
  assert.equal(photos.find('P999'), undefined);
  photos.show(true);
  assert.equal(photos.find('P999'), images[999]);
  photos.dispose();
  assert.equal(canvases[0].width, 0);
});

test('winner uses one bounded original, cancels stale loads and respects visibility', (t) => {
  const { images, canvases, urls } = environment(t);
  let redraws = 0;
  const photos = new MarblePhotos(() => redraws++);
  t.after(() => photos.dispose());
  const members = [
    { participantId: 'a', displayName: 'Alice' },
    { participantId: 'b', displayName: 'Bob' },
  ];
  photos.accept(
    members,
    members.map(({ participantId }) => ({ participantId, image: 'data:original' }))
  );
  photos.setWinner('a', new Blob(['a']));
  const stale = images.at(-1).onload;
  photos.setWinner('b', new Blob(['b']));
  stale();
  const winner = images.at(-1);
  winner.naturalWidth = 1024;
  winner.naturalHeight = 800;
  winner.onload();
  const canvas = photos.forWinner('Bob');
  assert.ok(canvas);
  assert.equal(canvas.width, 512);
  assert.equal(canvas.height, 512);
  assert.equal(photos.forWinner('Alice'), undefined);
  assert.equal(urls.size, 0);
  const before = redraws;
  photos.show(false);
  assert.equal(photos.forWinner('Bob'), undefined);
  photos.show(true);
  assert.equal(photos.forWinner('Bob'), canvas);
  photos.clearWinner();
  assert.equal(canvas.width, 0);
  assert.equal(photos.forWinner('Bob'), undefined);
  assert.ok(redraws > before);
  assert.ok(canvases.includes(canvas));
});
