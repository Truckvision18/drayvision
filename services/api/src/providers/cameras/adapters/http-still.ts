import type { CameraImageAdapter, ImageFetcher } from '../types.js';
import { imageType } from '../types.js';

/**
 * Generic still fetcher for an AUTHORIZED_EMBED camera: one HTTPS GET of the image URL recorded
 * in the camera's registry entry (the URL its authorization covers). No vendor API is assumed.
 * The capture time is the response's standard HTTP `Last-Modified` header when present; without
 * it the still is shown as "fetched at" our retrieval time, and the app says so.
 */
export const httpStill: CameraImageAdapter = {
  name: 'http-still',
  async fetchStill(camera, ctx) {
    const url = camera.image.url;
    if (!url) throw new Error(`camera ${camera.camera_id}: no image URL registered`);
    const res = await ctx.fetch(url, { timeoutMs: ctx.timeoutMs, maxBytes: ctx.maxBytes });
    if (res.status !== 200) throw new Error(`camera ${camera.camera_id}: source answered HTTP ${res.status}`);
    const type = imageType(res.contentType);
    if (!type) throw new Error(`camera ${camera.camera_id}: source sent ${res.contentType ?? 'no content type'}, not an image`);
    if (res.body.length === 0) throw new Error(`camera ${camera.camera_id}: empty image`);
    const lm = res.lastModified ? new Date(res.lastModified) : null;
    return { contentType: type, body: res.body, capturedAt: lm && Number.isFinite(lm.getTime()) ? lm : null };
  },
};

/** Node's fetch as an ImageFetcher: time-limited, and it stops reading past `maxBytes`. */
export const nodeImageFetcher: ImageFetcher = async (url, { timeoutMs, maxBytes }) => {
  const res = await fetch(url, { headers: { 'user-agent': 'DrayVision-camera-proxy/1.0' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  const declared = Number(res.headers.get('content-length') ?? 'NaN');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`image is ${declared} bytes (limit ${maxBytes})`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`image exceeds ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return { status: res.status, contentType: res.headers.get('content-type'), lastModified: res.headers.get('last-modified'), body: Buffer.concat(chunks) };
};
