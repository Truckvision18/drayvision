import { readFileSync } from 'node:fs';
import { haversineM, NoPhotoZoneSchema, type LngLat, type NoPhotoZone, type PhotoPolicy } from '@drayvision/shared';
import { z } from 'zod';
import { fromRoot } from '../paths.js';

const ZoneFileSchema = z.object({ version: z.string().min(1), zones: z.array(NoPhotoZoneSchema) }).strict();

export const PHOTOS_WELCOME = 'Photos are welcome here — from public roads, while parked.';

/**
 * Places where photography is prohibited (Phase 10). Every zone names its source; the list ships
 * empty until sourced entries are added (data/no-photo-zones/README.md). The upload flow refuses
 * a photo whose facility, pin, EXIF location or device location falls inside a zone, and says why.
 */
export class NoPhotoZones {
  constructor(
    readonly zones: readonly NoPhotoZone[],
    readonly version: string,
  ) {
    const ids = new Set<string>();
    for (const z of zones) {
      if (ids.has(z.id)) throw new Error(`Duplicate no-photo zone id ${z.id}`);
      ids.add(z.id);
    }
  }

  static load(files: readonly string[]): NoPhotoZones {
    const parsed = files.map((f) => {
      const r = ZoneFileSchema.safeParse(JSON.parse(readFileSync(fromRoot(f), 'utf8')));
      if (!r.success) throw new Error(`Invalid no-photo zone file ${f}: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      return r.data;
    });
    return new NoPhotoZones(
      parsed.flatMap((p) => p.zones),
      parsed.map((p) => p.version).join('+') || 'none',
    );
  }

  /** The first zone containing any of the points. */
  containing(points: ReadonlyArray<LngLat | null | undefined>): NoPhotoZone | null {
    for (const p of points) {
      if (!p) continue;
      const hit = this.zones.find((z) => haversineM(p, z.center) <= z.radius_m);
      if (hit) return hit;
    }
    return null;
  }

  policy(points: ReadonlyArray<LngLat | null | undefined>): PhotoPolicy {
    const zone = this.containing(points);
    if (!zone) return { allowed: true, zone: null, message: PHOTOS_WELCOME };
    return {
      allowed: false,
      zone: { id: zone.id, name: zone.name, reason: zone.reason, source: zone.source },
      message: `Photos aren’t allowed here: ${zone.name}. ${zone.reason}`,
    };
  }
}
