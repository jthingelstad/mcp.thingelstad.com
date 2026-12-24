// view_photo, this server's own tool: archive photos come back as image
// content, so a client shows them and the model can see them. The address is
// the caller's, so only the archive's photo hosts are fetched (never an open
// image proxy), a redirect is followed only to another of them, and the
// bytes, not the headers, say whether it is an image.
import { readBounded } from '../bounded.mjs';

export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 1_000_000;
export const BYTE_BUDGET = 1_500_000;

const PHOTO_HOSTS = new Set([
  'cdn.uploads.micro.blog',
  'assets.buttondown.email',
  'buttondown-attachments.s3.us-west-2.amazonaws.com'
]);

export const VIEW_PHOTO_DECLARATION = {
  name: 'view_photo',
  title: 'View archive photos',
  annotations: { title: 'View archive photos', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  description:
    'Look at up to 3 archive photos (image_url values from media_search): the images come back to you, so describe what they show, not their captions. Archive photo hosts only; an original too large to show is refused, and its URL still works as a link. Embed a chosen photo as [![alt](image_url)](source_url).',
  inputSchema: {
    type: 'object',
    properties: {
      image_urls: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_IMAGES,
        description: 'image_url values from media_search results (1 to 3).'
      }
    },
    required: ['image_urls'],
    additionalProperties: false
  },
  outputSchema: {
    type: 'object',
    properties: {
      shown: { type: 'array' },
      refused: { type: 'array' },
      server_version: { type: 'string' }
    },
    required: ['shown', 'refused', 'server_version']
  }
};

const isThingelstad = (host) => host === 'thingelstad.com' || host.endsWith('.thingelstad.com');
const photoHost = (host) => isThingelstad(host) || PHOTO_HOSTS.has(host);

/** The https address to fetch for value, or null. thingelstad.com over http is read over https. */
export function photoUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol === 'http:' && isThingelstad(host)) url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !photoHost(host)) return null;
  return url.href;
}

function refusal(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:' && photoHost(url.hostname.toLowerCase())) return 'not served over https';
    return 'not an archive photo host';
  } catch {
    return 'not a URL';
  }
}

/** The image type the bytes show, or null. */
export function sniffImage(buffer) {
  if (buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head = buffer.subarray(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

// Fetches an image, following up to three redirects that stay on photo hosts.
// The micro.blog resizer is reached only from a URL built here.
// timeoutMs bounds the whole fetch: every hop and the body share one signal.
async function fetchImage(url, { fetchImpl, timeoutMs, allow = photoUrl }) {
  const signal = AbortSignal.timeout(timeoutMs);
  let next = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetchImpl(next, { redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      const target = location ? allow(new URL(location, next).href) : null;
      if (!target) return { reason: 'redirected off the archive' };
      next = target;
      continue;
    }
    if (!response.ok) {
      const outage = response.status >= 500 || response.status === 429;
      return { reason: `fetch failed (${response.status})`, ...(outage ? { outage: true } : {}) };
    }
    const buffer = await readBounded(response, 20_000_000);
    if (!buffer) return { reason: 'too large', large: true };
    const mimeType = sniffImage(buffer);
    return mimeType ? { buffer, mimeType } : { reason: 'not an image (by its bytes)' };
  }
  return { reason: 'too many redirects' };
}

const resizerAllows = (value) => {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'micro.blog') return url.href;
  } catch {
    /* not a URL */
  }
  return photoUrl(value);
};

/**
 * Fetches the photos: { photos: [{url, mimeType, data, bytes}], refused:
 * [{url, reason}], failure }. When none is shown, failure says why, for the
 * quota: 'invalid_arguments' (no usable list, or every address refused before
 * a fetch), 'unavailable' (every fetch failed at the network or the host's
 * end), or 'tool_error' (what was fetched could not be shown).
 */
export async function fetchPhotos(urls, { fetchImpl = fetch, deadline = Infinity } = {}) {
  const within = (capMs) => Math.max(0, Math.min(capMs, deadline - Date.now()));
  const list = (Array.isArray(urls) ? urls : []).map((value) => String(value ?? '').trim()).filter(Boolean);
  const photos = [];
  const refused = [];
  const causes = [];
  const refuse = (url, reason, cause) => {
    refused.push({ url, reason });
    causes.push(cause);
  };
  let budget = BYTE_BUDGET;
  for (const [index, raw] of list.entries()) {
    if (index >= MAX_IMAGES) {
      refuse(raw.slice(0, 300), `over the ${MAX_IMAGES}-photo limit for one call`, 'argument');
      continue;
    }
    const url = photoUrl(raw);
    if (!url) {
      refuse(raw.slice(0, 300), refusal(raw), 'argument');
      continue;
    }
    if (within(10_000) < 1000) {
      refuse(url, 'out of time for this call; ask for it again', 'outage');
      continue;
    }
    try {
      let image = await fetchImage(url, { fetchImpl, timeoutMs: within(10_000) });
      const fits = (candidate) => candidate.buffer && candidate.buffer.length <= Math.min(MAX_IMAGE_BYTES, budget);
      if (image.large || (image.buffer && !fits(image))) {
        // One more try at viewing size, through micro.blog's resizer.
        image = await fetchImage(`https://micro.blog/photos/1024/${url}`, {
          fetchImpl,
          timeoutMs: within(15_000),
          allow: resizerAllows
        });
        if (!image.buffer || !fits(image)) {
          refuse(url, 'too large to show; link to it instead', image.outage ? 'outage' : 'content');
          continue;
        }
      }
      if (!image.buffer) {
        refuse(url, image.reason, image.outage ? 'outage' : 'content');
        continue;
      }
      budget -= image.buffer.length;
      photos.push({ url, mimeType: image.mimeType, data: image.buffer.toString('base64'), bytes: image.buffer.length });
    } catch {
      refuse(url, 'fetch failed', 'outage');
    }
  }
  let failure = null;
  if (!photos.length) {
    if (causes.every((cause) => cause === 'argument')) failure = 'invalid_arguments';
    else if (causes.every((cause) => cause !== 'content')) failure = 'unavailable';
    else failure = 'tool_error';
  }
  return { photos, refused, failure };
}
