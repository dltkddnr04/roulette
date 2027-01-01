// The wire format is a small inline raster, never a URL provided by a room member.
export const QR_AVATAR_SIZE = 96;
export const MAX_QR_AVATAR_BYTES = 8192;
export const MAX_PROFILE_BYTES = 64 * 1024;
export const AVATAR_PAGE_SIZE = 20;
export type RoomAvatar = Readonly<{ participantId: string; image: string }>;

const JPEG = 'data:image/jpeg;base64,';
const MAX_EDGE = 1024;

function jpegFrame(bytes: Uint8Array): [number, number] | null {
  const length = bytes.length;
  if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[length - 2] !== 255 || bytes[length - 1] !== 217) return null;
  let frame: [number, number] | null = null;
  let offset = 2;
  while (offset + 4 < length) {
    if (bytes[offset++] !== 255) return null;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    const size = bytes[offset] * 256 + bytes[offset + 1];
    if (size < 2 || offset + size >= length - 2) return null;
    if (marker === 0xda) return size >= 6 ? frame : null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      if (marker > 0xc2 || frame || size < 11 || bytes[offset + 2] !== 8) return null;
      frame = [bytes[offset + 5] * 256 + bytes[offset + 6], bytes[offset + 3] * 256 + bytes[offset + 4]];
    }
    offset += size;
  }
  return null;
}

export function isQrAvatar(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !value.startsWith(JPEG) ||
    value.length > JPEG.length + 4 * Math.ceil(MAX_QR_AVATAR_BYTES / 3)
  )
    return false;
  try {
    const data = value.slice(JPEG.length);
    const raw = atob(data);
    if (raw.length > MAX_QR_AVATAR_BYTES || btoa(raw) !== data) return false;
    const frame = jpegFrame(Uint8Array.from(raw, (char) => char.charCodeAt(0)));
    return frame?.[0] === QR_AVATAR_SIZE && frame[1] === QR_AVATAR_SIZE;
  } catch {
    return false;
  }
}

// Sniff the raster header before allowing even a trusted provider's bytes
// through. In particular an SVG, HTML error page or enormous bitmap is not a skin.
function rasterType(bytes: Uint8Array): string | null {
  if (bytes.length < 24 || bytes.length > MAX_PROFILE_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bounded = (width: number, height: number) => width > 0 && height > 0 && width <= MAX_EDGE && height <= MAX_EDGE;
  if (
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    view.getUint32(12) === 0x49484452
  ) {
    return bounded(view.getUint32(16), view.getUint32(20)) ? 'png' : null;
  }
  if (
    view.getUint32(0) === 0x52494646 &&
    view.getUint32(8) === 0x57454250 &&
    bytes.length >= 30 &&
    view.getUint32(4, true) === bytes.length - 8
  ) {
    const tag = view.getUint32(12);
    if (tag === 0x56503820 && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42)
      return bounded(view.getUint16(26, true) & 16383, view.getUint16(28, true) & 16383) ? 'webp' : null;
    if (tag === 0x5650384c && bytes[20] === 47) {
      const info = view.getUint32(21, true);
      return bounded((info & 16383) + 1, ((info >>> 14) & 16383) + 1) ? 'webp' : null;
    }
    if (tag === 0x56503858 && !(bytes[20] & 2))
      return bounded((view.getUint32(24, true) & 0xffffff) + 1, (view.getUint32(26, true) >>> 8) + 1) ? 'webp' : null;
    return null;
  }
  const frame = jpegFrame(bytes);
  return frame && bounded(...frame) ? 'jpeg' : null;
}

export function encodeProviderAvatar(bytes: Uint8Array): string | null {
  const kind = rasterType(bytes);
  if (!kind) return null;
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192)
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  return `data:image/${kind};base64,${btoa(binary)}`;
}

export function isRoomAvatar(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= JPEG.length + 4 * Math.ceil(MAX_PROFILE_BYTES / 3) &&
    /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}
