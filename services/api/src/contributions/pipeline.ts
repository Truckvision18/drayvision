import { createRequire } from 'node:module';
import type { LngLat } from '@drayvision/shared';
import sharp from 'sharp';
import type { Metadata, OverlayOptions } from 'sharp';
import type { AppConfig } from '../../config/index.js';
import { HttpError } from '../errors.js';

const require = createRequire(import.meta.url);
// exif-reader is CommonJS (`export =`); load it the CommonJS way.
const readExif = require('exif-reader') as (buf: Buffer) => {
  Photo?: { DateTimeOriginal?: Date; OffsetTimeOriginal?: string };
  Image?: { DateTime?: Date };
  GPSInfo?: { GPSLatitude?: number[]; GPSLatitudeRef?: string; GPSLongitude?: number[]; GPSLongitudeRef?: string };
};

/** A face or licence plate in the normalized image (auto-rotated, resized), in pixels. */
export interface RedactionRegion {
  kind: 'FACE' | 'PLATE';
  left: number;
  top: number;
  width: number;
  height: number;
  score: number;
}

/**
 * Finds faces and licence plates. No detector is chosen yet (vendor / model, licence, price and
 * accuracy must be checked first; see README "Phase 10" flags). Until one is, `contributions.
 * redaction.detector = 'none'` and photo uploads are refused: fail closed.
 */
export interface RedactionDetector {
  readonly name: string;
  detect(image: { data: Buffer; width: number; height: number }): Promise<RedactionRegion[]>;
}

/** Tests only: returns the regions the test placed in its synthetic image. */
export class FixtureDetector implements RedactionDetector {
  readonly name = 'fixture';
  constructor(private readonly regions: (img: { width: number; height: number }) => RedactionRegion[] = () => []) {}
  async detect(image: { width: number; height: number }): Promise<RedactionRegion[]> {
    return this.regions(image);
  }
}

export class RedactionUnavailableError extends HttpError {
  constructor() {
    super(503, 'PHOTO_REDACTION_UNAVAILABLE', 'Photo uploads are paused: automatic face and licence-plate blurring isn’t set up yet. You can still add a note or report a condition.');
  }
}

export class UnsupportedImageError extends HttpError {
  constructor(message: string) {
    super(422, 'UNSUPPORTED_IMAGE', message);
  }
}

export interface ExifFacts {
  /** DateTimeOriginal, corrected by OffsetTimeOriginal when the camera wrote one (else read as UTC). */
  capturedAt: Date | null;
  gps: LngLat | null;
}

export interface ProcessedPhoto {
  /** Blurred, re-encoded JPEG with no EXIF / XMP / IPTC / ICC metadata. */
  publicCopy: { bytes: Buffer; width: number; height: number };
  /** The unblurred upload, in memory only; the caller keeps it only for a documented moderation need. */
  original: Buffer;
  exif: ExifFacts;
  regions: RedactionRegion[];
  detector: string;
}

function dmsToDegrees(dms: number[] | undefined, ref: string | undefined): number | null {
  if (!dms || dms.length === 0 || dms.some((n) => !Number.isFinite(n))) return null;
  const [d = 0, m = 0, s = 0] = dms;
  const deg = d + m / 60 + s / 3600;
  return ref === 'S' || ref === 'W' ? -deg : deg;
}

/** Read capture time and location from an EXIF block (sharp's `metadata().exif`). Never throws. */
export function readExifFacts(exifBlock: Buffer | undefined): ExifFacts {
  if (!exifBlock) return { capturedAt: null, gps: null };
  try {
    const e = readExif(exifBlock);
    let capturedAt = e.Photo?.DateTimeOriginal ?? e.Image?.DateTime ?? null;
    // exif-reader reads the camera's local wall-clock time as UTC; apply the offset when present.
    const off = /^([+-])(\d{2}):(\d{2})$/.exec(e.Photo?.OffsetTimeOriginal ?? '');
    if (capturedAt && off) {
      const mins = (Number(off[2]) * 60 + Number(off[3])) * (off[1] === '-' ? -1 : 1);
      capturedAt = new Date(capturedAt.getTime() - mins * 60_000);
    }
    if (capturedAt && Number.isNaN(capturedAt.getTime())) capturedAt = null;
    const lat = dmsToDegrees(e.GPSInfo?.GPSLatitude, e.GPSInfo?.GPSLatitudeRef);
    const lng = dmsToDegrees(e.GPSInfo?.GPSLongitude, e.GPSInfo?.GPSLongitudeRef);
    const gps = lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0) ? { lng, lat } : null;
    return { capturedAt, gps };
  } catch {
    return { capturedAt: null, gps: null };
  }
}

/**
 * The photo pipeline. Nothing leaves it with a face, a plate or metadata:
 *  1. refuse unless a face / plate detector is configured (fail closed)
 *  2. decode (JPEG / PNG only, pixel cap against decompression bombs) and read EXIF time + GPS
 *  3. normalize: apply the EXIF orientation, resize, flatten → a metadata-free JPEG
 *  4. detect faces and plates on the normalized image; pixelate + blur each (with padding)
 *  5. re-encode without metadata and VERIFY the output carries none (else refuse)
 * The original stays in memory; the caller deletes it unless a documented moderation need applies.
 */
export class PhotoPipeline {
  constructor(
    private readonly cfg: AppConfig['contributions']['photo'],
    private readonly detector: RedactionDetector | null,
  ) {}

  get enabled(): boolean {
    return this.detector !== null;
  }

  async process(input: Buffer): Promise<ProcessedPhoto> {
    const detector = this.detector;
    if (!detector) throw new RedactionUnavailableError();
    if (input.length > this.cfg.maxUploadBytes) throw new UnsupportedImageError(`Photo is too large (max ${Math.round(this.cfg.maxUploadBytes / 1_048_576)} MB).`);

    let meta: Metadata;
    try {
      meta = await sharp(input, { limitInputPixels: this.cfg.maxPixels, failOn: 'error' }).metadata();
    } catch {
      throw new UnsupportedImageError('That file isn’t a photo we can read. Send a JPEG or PNG.');
    }
    if (meta.format !== 'jpeg' && meta.format !== 'png') throw new UnsupportedImageError('Send the photo as a JPEG or PNG.');
    if (!meta.width || !meta.height || meta.width * meta.height > this.cfg.maxPixels) throw new UnsupportedImageError('Photo has too many pixels.');
    const exif = readExifFacts(meta.exif);

    // Normalize. sharp writes no metadata unless asked (withMetadata / keepExif), so this copy is clean.
    const normalized = await sharp(input, { limitInputPixels: this.cfg.maxPixels })
      .rotate()
      .resize({ width: this.cfg.maxDimensionPx, height: this.cfg.maxDimensionPx, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 95 })
      .toBuffer({ resolveWithObject: true });
    const { width, height } = normalized.info;

    const regions = (await detector.detect({ data: normalized.data, width, height })).filter((r) => r.width > 0 && r.height > 0);
    const overlays = await Promise.all(regions.map((r) => this.redactedPatch(normalized.data, r, width, height)));
    const out = await sharp(normalized.data)
      .composite(overlays.filter((o): o is OverlayOptions => o !== null))
      .jpeg({ quality: this.cfg.jpegQuality })
      .toBuffer({ resolveWithObject: true });

    // Belt and braces: never return a public copy that carries metadata.
    const check = await sharp(out.data).metadata();
    if (check.exif || check.xmp || check.iptc || check.icc) throw new Error('photo pipeline: metadata survived re-encoding');

    return {
      publicCopy: { bytes: out.data, width: out.info.width, height: out.info.height },
      original: input,
      exif,
      regions,
      detector: detector.name,
    };
  }

  /** Pixelate then blur one padded region, clamped to the image. */
  private async redactedPatch(img: Buffer, r: RedactionRegion, width: number, height: number): Promise<OverlayOptions | null> {
    const padX = Math.round(r.width * this.cfg.redactionPadding);
    const padY = Math.round(r.height * this.cfg.redactionPadding);
    const left = Math.max(0, Math.floor(r.left - padX));
    const top = Math.max(0, Math.floor(r.top - padY));
    const right = Math.min(width, Math.ceil(r.left + r.width + padX));
    const bottom = Math.min(height, Math.ceil(r.top + r.height + padY));
    const w = right - left;
    const h = bottom - top;
    if (w <= 0 || h <= 0) return null;
    // Pixelate (destroys detail irreversibly), then blur away the block edges.
    const tiny = await sharp(img)
      .extract({ left, top, width: w, height: h })
      .resize(Math.max(1, Math.round(w / 16)), Math.max(1, Math.round(h / 16)), { fit: 'fill' })
      .png()
      .toBuffer();
    const patch = await sharp(tiny).resize(w, h, { fit: 'fill', kernel: 'nearest' }).blur(this.cfg.redactionBlurSigma).png().toBuffer();
    return { input: patch, left, top };
  }
}

/**
 * The configured detector. 'fixture' finds nothing on a real photo — it would publish faces and
 * plates — so it is refused outside the test environment.
 */
export function createDetector(kind: AppConfig['contributions']['redaction']['detector'], environment: AppConfig['environment']): RedactionDetector | null {
  switch (kind) {
    case 'none':
      return null;
    case 'fixture':
      if (environment !== 'test') throw new Error(`contributions.redaction.detector = 'fixture' is for tests only (environment ${environment}); use 'none' until a detector is chosen.`);
      return new FixtureDetector();
  }
}
