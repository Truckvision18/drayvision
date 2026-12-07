import { existsSync, readFileSync } from 'node:fs';
import { haversineM, ServiceDirectoryFileSchema, type LngLat, type ServiceKind, type ServicePlace } from '@drayvision/shared';
import { fromRoot } from '../paths.js';
import { getRights } from '../rights/registry.js';

/**
 * The organic half of the service directory (Phase 12): fuel, truck parking, repair, tire and
 * yard places from `sponsored.directory.placeFiles`, each naming its source and the rights entry
 * that governs showing it. Loaded once at boot; an invalid file, a duplicate id or an unknown
 * rights entry stops the boot. Nobody pays to be in it, and nothing in it is sponsored.
 */
export class ServicePlaces {
  private constructor(
    readonly version: string,
    readonly records: readonly ServicePlace[],
  ) {}

  static load(files: readonly string[]): ServicePlaces {
    const versions: string[] = [];
    const records: ServicePlace[] = [];
    for (const file of files) {
      const path = fromRoot(file);
      if (!existsSync(path)) throw new Error(`Service place file ${file} not found (sponsored.directory.placeFiles)`);
      const parsed = ServiceDirectoryFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 10).map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
        throw new Error(`Invalid service place file ${file}:\n${issues}`);
      }
      versions.push(parsed.data.version);
      records.push(...parsed.data.records);
    }
    return ServicePlaces.of(records, versions.join('+'));
  }

  static of(records: readonly ServicePlace[], version: string): ServicePlaces {
    const seen = new Set<string>();
    for (const r of records) {
      if (seen.has(r.id)) throw new Error(`Service place ${r.id} appears twice in the directory`);
      seen.add(r.id);
      if (!getRights(r.provenance.rights_id)) throw new Error(`Service place ${r.id} names rights entry "${r.provenance.rights_id}", which is not in the rights registry`);
    }
    return new ServicePlaces(version, records);
  }

  /** Places offering `kind` within `radiusM` of `center`, with their distance. */
  near(kind: ServiceKind, center: LngLat, radiusM: number): Array<{ place: ServicePlace; distance_m: number }> {
    const out: Array<{ place: ServicePlace; distance_m: number }> = [];
    for (const place of this.records) {
      if (!place.kinds.includes(kind)) continue;
      const d = haversineM(center, place.location);
      if (d <= radiusM) out.push({ place, distance_m: Math.round(d) });
    }
    return out;
  }
}
