import type { CameraImageTypeSchema } from '@drayvision/shared';
import type { z } from 'zod';
import type { AuthorizedEmbedCamera } from '../../rights/cameras.js';

export type CameraImageType = z.infer<typeof CameraImageTypeSchema>;

/** One still from a source. `capturedAt` is the source's own time for it, when it gives one. */
export interface StillImage {
  contentType: CameraImageType;
  body: Buffer;
  capturedAt: Date | null;
}

/** A plain HTTP GET with a time and size limit — server-side only (devices never reach a source). */
export type ImageFetcher = (
  url: string,
  opts: { timeoutMs: number; maxBytes: number },
) => Promise<{ status: number; contentType: string | null; lastModified: string | null; body: Buffer }>;

export interface ImageFetchContext {
  fetch: ImageFetcher;
  now: () => Date;
  timeoutMs: number;
  maxBytes: number;
}

/**
 * How our server gets a still for one camera. Adapters accept ONLY an `AuthorizedEmbedCamera`,
 * which nothing but the registry gate (`decideCamera`) can produce: an unregistered, LINK_ONLY
 * or DO_NOT_USE camera can never reach a source through here.
 */
export interface CameraImageAdapter {
  readonly name: string;
  fetchStill(camera: AuthorizedEmbedCamera, ctx: ImageFetchContext): Promise<StillImage>;
}

export const IMAGE_TYPES: readonly CameraImageType[] = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

/** "image/jpeg; charset=…" → "image/jpeg" if it is an image type we pass on, else null. */
export function imageType(contentType: string | null): CameraImageType | null {
  const t = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const norm = t === 'image/jpg' ? 'image/jpeg' : t;
  return (IMAGE_TYPES as readonly string[]).includes(norm) ? (norm as CameraImageType) : null;
}
