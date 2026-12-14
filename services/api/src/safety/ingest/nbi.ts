import { HazardSchema, type Hazard, type HazardInput } from '@drayvision/shared';
import { parseTable } from './csv.js';
import { inBBox, slug, type AdapterResult, type BBox, type RawFile, type SourceMeta } from './types.js';

/**
 * FHWA National Bridge Inventory — state DOT data (priority 1).
 *
 * The NBI is the bridge inventory each state DOT submits to FHWA; we read FHWA's per-state
 * delimited files (e.g. https://www.fhwa.dot.gov/bridge/nbi/2025/delimited/NY25.txt): comma
 * separated, single-quote text qualifier, one row per structure ("on" records, item 5A = 1).
 *
 * Items used (FHWA Recording and Coding Guide, FHWA-PD-96-001, verified 2026-11-30):
 *   8   STRUCTURE_NUMBER_008          structure id
 *   16  LAT_016   (DDMMSSss)          latitude — "may be the beginning of the bridge … or any
 *   17  LONG_017  (DDDMMSSss)         other consistent point"; all zeros is acceptable coding
 *   6A  FEATURES_DESC_006A            what passes under
 *   7   FACILITY_CARRIED_007          what the structure carries
 *   41  OPEN_CLOSED_POSTED_041        A open · B posting recommended · D open, temporary shoring ·
 *                                     E temporary structure · G not yet open · K closed ·
 *                                     P posted for load · R posted for other load-capacity restriction
 *   42A SERVICE_ON_042A               1 hwy · 2 rail · 3 ped · 4 hwy-rail · 5 hwy-ped · 6/7/8 interchange levels · 9 building · 0 other
 *   42B SERVICE_UND_042B              1 hwy · 2 rail · 3 ped · 4 hwy-rail · 5 water · 6 hwy-water · 7 rail-water · 8 hwy-water-rail · 9 relief · 0 other
 *   49  STRUCTURE_LEN_MT_049          structure length (m)
 *   53  VERT_CLR_OVER_MT_053          min vertical clearance over the bridge roadway (m); 99.99 = none / ≥ 30 m
 *   54A VERT_CLR_UND_REF_054A         H highway · R railroad · N neither beneath (when both, the most critical is coded)
 *   54B VERT_CLR_UND_054B             min vertical underclearance (m); 99.99 = ≥ 30 m
 *   90  DATE_OF_INSPECT_090           last inspection (MMYY)
 * Item 10 (inventory route min vertical clearance) is deliberately NOT used: for multiple
 * openings it codes the GREATEST of the minimum clearances — the practical maximum.
 *
 * Location: one point per structure, often its start. Records are matched anywhere within the
 * structure's length (+ the base radius) of that point, in any direction (see safety/match.ts)
 * — safe, but it over-rejects near long viaducts until structures are conflated with road
 * geometry.
 */

const HIGHWAY_ON = new Set(['1', '4', '5', '6', '7', '8']);
const HIGHWAY_UNDER = new Set(['1', '4', '6', '8']);
const NO_RESTRICTION_M = 30; // "when the restriction is 30 meters or greater, code 9999" (delimited files: 99.99)

/** DDMMSSss / DDDMMSSss → decimal degrees (longitude negative: western hemisphere). Null when absent. */
export function nbiCoord(raw: string, isLongitude: boolean): { deg: number; minutePrecisionOnly: boolean } | null {
  const v = raw.trim();
  if (!/^\d+$/.test(v) || Number(v) === 0) return null;
  const s = v.padStart(isLongitude ? 9 : 8, '0');
  const d = Number(s.slice(0, isLongitude ? 3 : 2));
  const m = Number(s.slice(isLongitude ? 3 : 2, isLongitude ? 5 : 4));
  const sec = Number(s.slice(isLongitude ? 5 : 4)) / 100;
  if (m >= 60 || sec >= 60) return null;
  const deg = d + m / 60 + sec / 3600;
  return { deg: isLongitude ? -deg : deg, minutePrecisionOnly: sec === 0 };
}

/** MMYY / MYY → YYYY-MM-01. */
export function nbiInspectionDate(raw: string, releaseYear: number): string | null {
  const v = raw.trim();
  if (!/^\d{3,4}$/.test(v)) return null;
  const mm = Number(v.slice(0, v.length - 2));
  const yy = Number(v.slice(-2));
  if (mm < 1 || mm > 12) return null;
  const year = 2000 + yy > releaseYear ? 1900 + yy : 2000 + yy;
  return `${year}-${String(mm).padStart(2, '0')}-01`;
}

const num = (s: string | undefined): number | null => {
  if (s === undefined || s.trim() === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const tidy = (s: string | undefined): string | null => (s && s.replace(/\s+/g, ' ').trim()) || null;

export interface NbiOptions {
  state: 'NY' | 'NJ';
  releaseYear: number;
  bbox: BBox;
  raw: RawFile;
  /** Base point-match radius (config.safety.hazardMatchRadiusM). */
  baseRadiusM: number;
}

export function nbiSourceMeta(o: Pick<NbiOptions, 'state' | 'releaseYear' | 'raw'>): SourceMeta {
  const file = o.raw.url.split('/').pop()!;
  return {
    source_id: `fhwa-nbi-${o.state.toLowerCase()}`,
    source_name: `FHWA National Bridge Inventory (${o.state === 'NY' ? 'NYSDOT' : 'NJDOT'} submission)`,
    source_kind: 'STATE_DOT',
    dataset_version: `NBI ${o.releaseYear} delimited (${file})`,
    url: o.raw.url,
    retrieved_at: o.raw.retrieved_at,
    rights_id: 'fhwa-nbi',
  };
}

export function nbiRecords(text: string, o: NbiOptions): AdapterResult {
  const meta = nbiSourceMeta(o);
  const records: Hazard[] = [];
  let noCoords = 0;
  let outside = 0;
  let coarse = 0;
  let undatedRecords = 0;

  for (const row of parseTable(text, ',', "'")) {
    const structure = (row.STRUCTURE_NUMBER_008 ?? '').trim();
    if (!structure) continue;
    const lat = nbiCoord(row.LAT_016 ?? '', false);
    const lng = nbiCoord(row.LONG_017 ?? '', true);
    if (!lat || !lng) {
      noCoords++;
      continue;
    }
    if (!inBBox(o.bbox, lng.deg, lat.deg)) {
      outside++;
      continue;
    }
    const lengthM = num(row.STRUCTURE_LEN_MT_049) ?? 0;
    // Minute-only coordinates are ±1 arc-minute (~1.9 km of latitude): widen the match radius to match.
    const imprecise = lat.minutePrecisionOnly && lng.minutePrecisionOnly;
    if (imprecise) coarse++;
    const radius = Math.round(o.baseRadiusM + lengthM + (imprecise ? 1_900 : 0));
    let inspected = nbiInspectionDate(row.DATE_OF_INSPECT_090 ?? '', o.releaseYear);
    if (!inspected) {
      inspected = `${o.releaseYear}-01-01`;
      undatedRecords++;
    }
    const carried = tidy(row.FACILITY_CARRIED_007);
    const crossed = tidy(row.FEATURES_DESC_006A);
    const label = `${carried ?? 'structure'} over ${crossed ?? 'unnamed feature'}`;
    const base = (kind: string, applies: 'UNDER' | 'ON'): Omit<HazardInput, 'type' | 'value' | 'description'> => ({
      id: `nbi-${o.state.toLowerCase()}-${slug(structure)}-${kind}`,
      location: { lng: Number(lng.deg.toFixed(6)), lat: Number(lat.deg.toFixed(6)) },
      match_radius_m: radius,
      applies,
      structure: { id: structure, name: tidy(row.LOCATION_009), carried, crossed },
      provenance: {
        source_id: meta.source_id,
        source_name: meta.source_name,
        source_kind: 'STATE_DOT',
        source_date: inspected!,
        dataset_version: meta.dataset_version,
        source_record_id: structure,
        retrieved_at: meta.retrieved_at,
        url: meta.url,
        rights_id: meta.rights_id,
      },
      confidence: 'HIGH',
    });
    const push = (r: HazardInput) => records.push(HazardSchema.parse(r));

    // -- vertical clearance UNDER the structure (for traffic on the road beneath) --
    const ref = (row.VERT_CLR_UND_REF_054A ?? '').trim().toUpperCase();
    const under = num(row.VERT_CLR_UND_054B);
    const highwayBeneath = ref === 'H' || HIGHWAY_UNDER.has((row.SERVICE_UND_042B ?? '').trim());
    if (highwayBeneath) {
      if (ref === 'N' || ref === '' || under === null || under <= 0) {
        const why =
          ref === 'N' && under !== null && under > 0
            ? `NBI coding conflict — item 42B says a road passes under, item 54A says none (54B ${under} m); clearance unverified`
            : 'a road passes under, clearance not recorded (NBI item 54)';
        push({ ...base('under', 'UNDER'), type: 'UNKNOWN_CLEARANCE', value: null, description: `${label}: ${why}` });
      } else if (under < NO_RESTRICTION_M) {
        const note = ref === 'R' ? ' (railroad is the coded critical feature; the road under is at least this high)' : '';
        push({ ...base('under', 'UNDER'), type: 'LOW_CLEARANCE', value: under, description: `${label}: clearance under the structure${note}` });
      }
    }

    // -- restrictions ON the structure (for traffic on its deck) --
    if (!HIGHWAY_ON.has((row.SERVICE_ON_042A ?? '').trim())) continue;
    const over = num(row.VERT_CLR_OVER_MT_053);
    if (over !== null && over > 0 && over < NO_RESTRICTION_M) {
      push({ ...base('over', 'ON'), type: 'LOW_CLEARANCE', value: over, description: `${label}: clearance over the bridge roadway (NBI item 53)` });
    }
    switch ((row.OPEN_CLOSED_POSTED_041 ?? '').trim().toUpperCase()) {
      case 'P':
        push({ ...base('posting', 'ON'), type: 'UNKNOWN_WEIGHT_LIMIT', value: null, description: `${label}: posted for load (NBI item 41 = P); the posted limit is not in the NBI` });
        break;
      case 'K':
        push({ ...base('status', 'ON'), type: 'TRUCK_RESTRICTION', restriction: 'CLOSED', value: null, description: `${label}: closed to all traffic (NBI item 41 = K)` });
        break;
      case 'G':
        push({ ...base('status', 'ON'), type: 'TRUCK_RESTRICTION', restriction: 'CLOSED', value: null, description: `${label}: new structure not yet open (NBI item 41 = G)` });
        break;
      case 'R':
        push({ ...base('status', 'ON'), type: 'ADVISORY', value: null, description: `${label}: posted for a load-capacity restriction other than weight (speed, number of vehicles…) — obey the posted sign` });
        break;
      case 'B':
        push({ ...base('status', 'ON'), type: 'ADVISORY', value: null, description: `${label}: load posting recommended but not in place — expect restrictions` });
        break;
      case 'D':
        push({ ...base('status', 'ON'), type: 'ADVISORY', value: null, description: `${label}: open only because of temporary shoring` });
        break;
      case 'E':
        push({ ...base('status', 'ON'), type: 'ADVISORY', value: null, description: `${label}: temporary structure carrying traffic` });
        break;
    }
  }

  const notes = [
    `${noCoords} structures in ${meta.dataset_version} have no usable coordinates (items 16/17) and cannot be matched to routes.`,
    `${outside} structures lie outside the region.`,
    ...(coarse ? [`${coarse} structures have minute-precision coordinates only; their match radius is widened by 1.9 km.`] : []),
    ...(undatedRecords ? [`${undatedRecords} structures have no inspection date; source_date falls back to ${o.releaseYear}-01-01.`] : []),
    'NBI points are one location per structure (often its start); restrictions are matched within the structure length of it, in any direction.',
    'Load-posted structures (item 41 = P) carry no posted limit in the NBI: they are recorded as UNKNOWN_WEIGHT_LIMIT and reject every truck until the posted value is ingested.',
  ];
  return { meta, raw: [o.raw], records, notes };
}
