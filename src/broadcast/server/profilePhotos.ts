import { encodeProviderAvatar, MAX_ORIGINAL_BYTES, MAX_PROFILE_BYTES, rasterType } from '../../roomAvatar';
import type { BroadcastBindings } from './authorization';
import { boundedText, object } from './http';
import type { BroadcastConnection } from './types';

type Source = 'twitch' | 'chzzk';

const hosts: Record<Source, ReadonlySet<string>> = {
  twitch: new Set(['static-cdn.jtvnw.net']),
  chzzk: new Set(['nng-phinf.pstatic.net', 'phinf.pstatic.net', 'ssl.pstatic.net']),
};

function validId(source: Source, id: unknown): id is string {
  return (
    typeof id === 'string' &&
    (source === 'twitch' ? /^[1-9]\d{0,19}$/.test(id) : /^[a-zA-Z0-9_-]{1,128}$/.test(id)) &&
    !/^(?:0|anonymous|null|undefined)$/i.test(id)
  );
}

/** Restrict the raw authority as well as the parsed URL, including explicit default ports. */
function imageUrl(source: Source, input: unknown, original = false): string | null {
  if (typeof input !== 'string' || input.length > 4096 || /[\s\p{Cc}\\]/u.test(input)) return null;
  const authority = /^https:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(input)?.[1]?.toLowerCase();
  if (!authority || !hosts[source].has(authority)) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || url.hostname !== authority)
      return null;
    // Twitch's documented example uses a size suffix. Only resize that exact filename pattern.
    if (!original && source === 'twitch') {
      url.pathname = url.pathname.replace(/-profile_image-300x300\.(png|jpg|jpeg)$/i, '-profile_image-70x70.$1');
    }
    return url.toString();
  } catch {
    return null;
  }
}

// CHZZK returns the original upload, which can exceed both room limits.
// Only transform an already allowlisted Naver image URL. Keep the bounded
// original as a fallback for CDN objects that do not support this preset.
async function profileImage(source: Source, url: string, signal: AbortSignal) {
  const thumbnail = new URL(url);
  if (source === 'chzzk' && thumbnail.hostname === 'nng-phinf.pstatic.net') {
    thumbnail.searchParams.set('type', 'f120_120');
    if (thumbnail.href !== url) {
      const image = await download(thumbnail.href, signal).catch(() => null);
      if (image || signal.aborted) return image;
    }
  }
  return download(url, signal);
}

async function download(url: string, signal: AbortSignal): Promise<string | null> {
  const bytes = await readRaster(url, signal, MAX_PROFILE_BYTES);
  return bytes ? encodeProviderAvatar(bytes) : null;
}

export async function originalResponse(url: string, signal: AbortSignal) {
  const bytes = await readRaster(url, AbortSignal.any([signal, AbortSignal.timeout(12000)]), MAX_ORIGINAL_BYTES);
  const kind = bytes && rasterType(bytes, true);
  if (!kind || !bytes) return new Response(null, { status: 404 });
  return new Response(bytes, {
    headers: {
      'Content-Type': `image/${kind}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}

async function readRaster(url: string, signal: AbortSignal, limit: number) {
  const response = await fetch(url, {
    signal,
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const length = response.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) {
    void response.body.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  // A compressed response may expand beyond its wire Content-Length.
  const capacity = length && !response.headers.has('content-encoding') ? Number(length) : limit;
  const bytes = new Uint8Array(capacity);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.byteLength > bytes.length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    return bytes.subarray(0, size);
  } finally {
    reader.releaseLock();
  }
}

async function lookup(url: string, headers: Record<string, string>, signal: AbortSignal) {
  const response = await fetch(url, { headers, signal, redirect: 'error', cache: 'no-store', credentials: 'omit' });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return {};
  }
  // A full Twitch batch may include 100 user descriptions.
  const data = object(JSON.parse(await boundedText(response, 512 * 1024)));
  return typeof data.code === 'number' && data.code >= 400 ? {} : object(data.content ?? data);
}

/** Fetch photos only for the provided participants. Failures leave the normal avatar in place. */
export async function getProfilePhotos(
  source: Source,
  userIds: readonly string[],
  env: BroadcastBindings,
  connection: Pick<BroadcastConnection, 'clientId' | 'accessToken' | 'signal'>,
  emit: (userId: string, dataUrl: string) => void,
  remember?: (id: string, url: string) => void
): Promise<void> {
  const { clientId, accessToken, signal } = connection;
  if (signal.aborted || !clientId || (source === 'twitch' && !accessToken)) return;
  const secret = env.CHZZK_CLIENT_SECRET;
  if (source === 'chzzk' && (!secret || env.CHZZK_CLIENT_ID !== clientId)) return;
  const ids = [...new Set(userIds.slice(0, 100).filter((id) => validId(source, id)))];
  if (!ids.length) return;
  const operation = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  const photos: Array<{ id: string; url: string; original: string }> = [];
  const batchSize = source === 'twitch' ? 100 : 20;
  for (let start = 0; start < ids.length && !operation.aborted; start += batchSize) {
    const batch = ids.slice(start, start + batchSize);
    const url = new URL(
      source === 'twitch' ? 'https://api.twitch.tv/helix/users' : 'https://openapi.chzzk.naver.com/open/v1/channels'
    );
    if (source === 'twitch') {
      for (const id of batch) url.searchParams.append('id', id);
    } else {
      url.searchParams.set('channelIds', batch.join(','));
    }
    try {
      const data = await lookup(
        url.toString(),
        source === 'twitch'
          ? { Authorization: `Bearer ${accessToken}`, 'Client-Id': clientId }
          : { 'Client-Id': clientId, 'Client-Secret': secret as string, 'Content-Type': 'application/json' },
        operation
      );
      if (!Array.isArray(data.data)) continue;
      const remaining = new Set(batch);
      for (const item of data.data) {
        const row = object(item);
        const id = source === 'twitch' ? row.id : row.channelId;
        if (!validId(source, id) || !remaining.delete(id)) continue;
        const url = imageUrl(source, source === 'twitch' ? row.profile_image_url : row.channelImageUrl);
        const original = imageUrl(source, source === 'twitch' ? row.profile_image_url : row.channelImageUrl, true);
        if (url && original) photos.push({ id, url, original });
      }
    } catch {
      // Other batches may still succeed.
    }
  }
  let next = 0;
  async function worker() {
    while (!operation.aborted && next < photos.length) {
      const photo = photos[next++];
      try {
        const dataUrl = await profileImage(source, photo.url, operation);
        if (dataUrl && !operation.aborted) {
          remember?.(photo.id, photo.original);
          emit(photo.id, dataUrl);
        }
      } catch {
        // A failed image must not affect the other participants.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, photos.length) }, worker));
}
