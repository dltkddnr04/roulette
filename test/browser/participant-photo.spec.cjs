const { test, expect } = require('@playwright/test');

test.use({ locale: 'en-US' });

async function imageFile(page, color, width = 240, height = 120) {
  const data = await page.evaluate(
    ({ color, width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      context.fillStyle = '#000';
      context.fillRect(0, 0, width, height);
      context.fillStyle = color;
      context.fillRect((width - height) / 2, 0, height, height);
      return canvas.toDataURL('image/png').split(',')[1];
    },
    { color, width, height }
  );
  return { name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
}

test('photo selection is cropped and encoded, and can be replaced and removed', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/join');
  const input = page.locator('#participant-photo');
  const preview = page.locator('.participant-photo-preview img');
  await input.setInputFiles(await imageFile(page, '#ff0000'));
  await expect(preview).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
  const first = await preview.getAttribute('src');
  const result = await preview.evaluate(async (image) => {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return { width: canvas.width, height: canvas.height, pixel: [...context.getImageData(128, 128, 1, 1).data] };
  });
  expect(result.width).toBe(256);
  expect(result.height).toBe(256);
  expect(result.pixel[0]).toBeGreaterThan(200);
  expect(result.pixel[1]).toBeLessThan(50);
  expect(Buffer.from(first.split(',')[1], 'base64').length).toBeLessThanOrEqual(8192);
  await input.setInputFiles(await imageFile(page, '#0000ff'));
  await expect(preview).not.toHaveAttribute('src', first);
  await page.getByRole('button', { name: 'Remove photo' }).click();
  await expect(preview).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Join', exact: true })).toBeEnabled();
});

test('high-entropy photos fit the QR byte limit at the required dimensions', async ({ page }) => {
  await page.goto('/join');
  const noise = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 512;
    const context = canvas.getContext('2d');
    const image = context.createImageData(512, 512);
    let seed = 17;
    for (let i = 0; i < image.data.length; i += 4) {
      for (let channel = 0; channel < 3; channel++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        image.data[i + channel] = seed >>> 24;
      }
      image.data[i + 3] = 255;
    }
    context.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('#participant-photo').setInputFiles({
    name: 'noise.png',
    mimeType: 'image/png',
    buffer: Buffer.from(noise, 'base64'),
  });
  const preview = page.locator('.participant-photo-preview img');
  await expect(preview).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
  const avatar = await preview.getAttribute('src');
  expect(Buffer.from(avatar.split(',')[1], 'base64').length).toBeLessThanOrEqual(8192);
  expect(
    await preview.evaluate(async (image) => {
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    })
  ).toEqual([256, 256]);
});

test('winner encoding failure keeps the regular photo available', async ({ page }) => {
  await page.goto('/join');
  await page.evaluate(() => {
    HTMLCanvasElement.prototype.toBlob = (callback) => callback(null);
  });
  await page.locator('#participant-photo').setInputFiles(await imageFile(page, '#00ff00'));
  await expect(page.locator('.participant-photo-preview img')).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Join', exact: true })).toBeEnabled();
});

test('invalid and unreadable photos leave joining without a photo available', async ({ page }) => {
  await page.goto('/join');
  const input = page.locator('#participant-photo');
  await input.setInputFiles({ name: 'photo.txt', mimeType: 'text/plain', buffer: Buffer.from('test') });
  await expect(page.getByRole('alert')).toContainText('JPEG, PNG, or WebP');
  await input.setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
  await expect(page.getByRole('alert')).toContainText('Could not read');
  await expect(page.locator('.participant-photo-preview img')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Join', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Remove photo' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('removing a photo during decoding prevents a late preview', async ({ page }) => {
  await page.goto('/join');
  await page.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (...args) => {
      await new Promise((resolve) => {
        window.finishPhotoDecode = resolve;
      });
      const result = await decode(...args);
      window.photoDecoded = true;
      return result;
    };
  });
  await page.locator('#participant-photo').setInputFiles(await imageFile(page, '#ff0000'));
  await expect(page.getByRole('status')).toContainText('Preparing photo');
  await page.waitForFunction(() => typeof window.finishPhotoDecode === 'function');
  await page.getByRole('button', { name: 'Remove photo' }).click();
  await page.evaluate(() => window.finishPhotoDecode());
  await page.waitForFunction(() => window.photoDecoded === true);
  await expect(page.locator('.participant-photo-preview img')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Join', exact: true })).toBeEnabled();
});
