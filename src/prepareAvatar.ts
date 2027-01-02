import { isQrAvatar, QR_AVATAR_SIZE } from './roomAvatar';

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_WINNER_BYTES = 64 * 1024;
const MAX_WINNER_EDGE = 512;
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function isSupportedParticipantPhoto(file: File): boolean {
  return PHOTO_TYPES.has(file.type) && file.size > 0 && file.size <= MAX_PHOTO_BYTES;
}

async function hasMatchingSignature(file: File): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (file.type === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (file.type === 'image/png') {
    return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => bytes[index] === byte);
  }
  return (
    file.type === 'image/webp' &&
    [0x52, 0x49, 0x46, 0x46, 0x57, 0x45, 0x42, 0x50].every(
      (byte, index) => bytes[index < 4 ? index : index + 4] === byte
    )
  );
}

async function loadPhoto(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // Some browsers support image elements for formats their bitmap decoder rejects.
    }
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('Image decode failed'));
      image.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function croppedCanvas(image: Awaited<ReturnType<typeof loadPhoto>>, size: number): HTMLCanvasElement {
  const side = Math.min(image.width, image.height);
  if (!Number.isFinite(side) || side < 1) throw new Error('Invalid image dimensions');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas unavailable');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, size, size);
  context.imageSmoothingQuality = 'high';
  context.drawImage(image.source, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, size, size);
  return canvas;
}

async function checkedPhoto(file: File): Promise<Awaited<ReturnType<typeof loadPhoto>>> {
  if (!isSupportedParticipantPhoto(file) || !(await hasMatchingSignature(file))) throw new Error('Unsupported image');
  return loadPhoto(file);
}

export async function prepareParticipantPhoto(file: File): Promise<string> {
  const image = await checkedPhoto(file);
  try {
    const canvas = croppedCanvas(image, QR_AVATAR_SIZE);
    for (const quality of [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0.05]) {
      const avatar = canvas.toDataURL('image/jpeg', quality);
      if (isQrAvatar(avatar)) return avatar;
    }
    // High-entropy images can exceed the limit even at the lowest JPEG
    // quality. Filter detail at a smaller size, then retain the wire dimensions.
    for (const edge of [192, 144, 96, 64, 32, 16]) {
      const reduced = croppedCanvas(image, edge);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas unavailable');
      context.drawImage(reduced, 0, 0, QR_AVATAR_SIZE, QR_AVATAR_SIZE);
      reduced.width = reduced.height = 0;
      for (const quality of [0.7, 0.5, 0.3, 0.1]) {
        const avatar = canvas.toDataURL('image/jpeg', quality);
        if (isQrAvatar(avatar)) return avatar;
      }
    }
    throw new Error('Could not encode image');
  } finally {
    image.close();
  }
}

/** Prepare a metadata-free JPEG for the winner display. */
export async function prepareWinnerPhoto(file: File): Promise<Blob> {
  const image = await checkedPhoto(file);
  try {
    const canvas = croppedCanvas(image, MAX_WINNER_EDGE);
    try {
      for (const quality of [0.92, 0.85, 0.75, 0.6, 0.45, 0.3, 0.15, 0.05]) {
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
        if (blob?.type === 'image/jpeg' && blob.size > 0 && blob.size <= MAX_WINNER_BYTES) return blob;
      }
      throw new Error('Could not encode winner image');
    } finally {
      canvas.width = canvas.height = 0;
    }
  } finally {
    image.close();
  }
}
