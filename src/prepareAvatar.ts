import { isQrAvatar, QR_AVATAR_SIZE } from './roomAvatar';

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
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

export async function prepareParticipantPhoto(file: File): Promise<string> {
  if (!isSupportedParticipantPhoto(file) || !(await hasMatchingSignature(file))) throw new Error('Unsupported image');
  const image = await loadPhoto(file);
  try {
    const side = Math.min(image.width, image.height);
    if (!Number.isFinite(side) || side < 1) throw new Error('Invalid image dimensions');
    const canvas = document.createElement('canvas');
    canvas.width = QR_AVATAR_SIZE;
    canvas.height = QR_AVATAR_SIZE;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(
      image.source,
      (image.width - side) / 2,
      (image.height - side) / 2,
      side,
      side,
      0,
      0,
      canvas.width,
      canvas.height
    );
    for (const quality of [0.85, 0.7, 0.55, 0.4, 0.25, 0.1]) {
      const avatar = canvas.toDataURL('image/jpeg', quality);
      if (isQrAvatar(avatar)) return avatar;
    }
    throw new Error('Could not encode image');
  } finally {
    image.close();
  }
}
