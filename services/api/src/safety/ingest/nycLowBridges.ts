import { createHash } from 'node:crypto';
import { feetToMetres, HazardSchema, type Hazard } from '@drayvision/shared';
import { inBBox, type AdapterResult, type BBox, type RawFile, type SourceMeta } from './types.js';

/**
 * NYC DOT "Citywide Low Bridges" — municipal low-clearance list (priority 2).
 *
 * NYC Open Data dataset rn6h-i66u links to a KML published by NYC DOT
 * (lowbridges_citywide_data_71309.kml, document name "NYC Low Bridges 7-13-2009"): "locations
 * with low vertical clearances on the limited access highway system". Each placemark carries
 * BRIDGE (the structure), Highway (the road beneath), BRIDGE_CLEARANCE_FEET / _INCHES and
 * per-direction clearances (Northbound/Southbound/Eastbound/Westbound Feet/Inches; 0 = not
 * given), Bridge Owner and Borough. Verified against the file on 2026-11-30.
 *
 * We take the LOWEST of the overall and any per-direction clearance (direction-agnostic
 * matching). The data is from 2009: a "fits" verdict resting on it is a warning
 * (safety.staleSourceDays), and it never outranks newer state DOT data — both are checked and
 * the lower clearance governs.
 */
export const NYC_LOW_BRIDGES_DATE = '2009-07-13';

export function nycSourceMeta(raw: RawFile): SourceMeta {
  return {
    source_id: 'nycdot-low-bridges',
    source_name: 'NYC DOT Citywide Low Bridges',
    source_kind: 'MUNICIPAL',
    dataset_version: `Citywide Low Bridges KML ${NYC_LOW_BRIDGES_DATE} (NYC Open Data rn6h-i66u)`,
    url: raw.url,
    retrieved_at: raw.retrieved_at,
    rights_id: 'nycdot-low-bridges',
  };
}

const decode = (s: string): string =>
  s
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

/** Field table inside a placemark description: <b>KEY</b> … <font …>VALUE</font>. */
function fields(description: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of description.matchAll(/<b>([^<]+)<\/b><\/font><\/td><td[^>]*>\s*<font[^>]*>([^<]*)<\/font>/g)) out[m[1]!.trim()] = m[2]!.trim();
  return out;
}

export function nycLowBridgeRecords(kml: string, o: { bbox: BBox; raw: RawFile; baseRadiusM: number }): AdapterResult {
  const meta = nycSourceMeta(o.raw);
  const records: Hazard[] = [];
  let unusable = 0;
  const seen = new Map<string, number>();
  for (const pm of kml.matchAll(/<Placemark>([\s\S]*?)<\/Placemark>/g)) {
    const body = decode(pm[1]!);
    const f = fields(body);
    const coords = /<coordinates>\s*([-\d.]+),([-\d.]+)/.exec(body);
    if (!coords) {
      unusable++;
      continue;
    }
    const lng = Number(coords[1]);
    const lat = Number(coords[2]);
    if (!inBBox(o.bbox, lng, lat)) continue;
    const ftIn = (ft?: string, inch?: string): number | null => {
      const F = Number(ft ?? 0);
      const I = Number(inch ?? 0);
      return Number.isFinite(F) && Number.isFinite(I) && F + I > 0 ? feetToMetres(F + I / 12) : null;
    };
    const values = [
      ftIn(f.BRIDGE_CLEARANCE_FEET, f.BRIDGE_CLEARANCE_INCHES),
      ftIn(f['Northbound Feet'], f['Northbound Inches']),
      ftIn(f['Southbound Feet'], f['Southbound Inches']),
      ftIn(f['Eastbound Feet'], f['Eastbound Inches']),
      ftIn(f['Westbound Feet'], f['Westbound Inches']),
    ].filter((v): v is number => v !== null);
    const bridge = f.BRIDGE?.trim() || null;
    const highway = f.Highway?.trim() || null;
    // Stable id from the source content (the KML has no ids); disambiguate exact duplicates.
    const key = createHash('sha256').update(`${bridge}|${highway}|${lng.toFixed(6)}|${lat.toFixed(6)}`).digest('hex').slice(0, 10);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    const id = `nycdot-lb-${key}${n > 1 ? `-${n}` : ''}`;
    const label = `${highway ?? 'road'} under ${bridge ?? 'a low bridge'}${f.Borough ? ` (${f.Borough})` : ''}`;
    records.push(
      HazardSchema.parse({
        id,
        type: values.length ? 'LOW_CLEARANCE' : 'UNKNOWN_CLEARANCE',
        value: values.length ? Number(Math.min(...values).toFixed(3)) : null,
        location: { lng: Number(lng.toFixed(6)), lat: Number(lat.toFixed(6)) },
        match_radius_m: o.baseRadiusM,
        applies: 'UNDER',
        description: values.length ? `${label}: low clearance (NYC DOT list)` : `${label}: listed as a low bridge, clearance not given`,
        structure: { id: `${bridge ?? '?'} / ${highway ?? '?'}`, name: bridge, carried: bridge, crossed: highway },
        provenance: {
          source_id: meta.source_id,
          source_name: meta.source_name,
          source_kind: 'MUNICIPAL',
          source_date: NYC_LOW_BRIDGES_DATE,
          dataset_version: meta.dataset_version,
          source_record_id: id,
          retrieved_at: meta.retrieved_at,
          url: meta.url,
          rights_id: meta.rights_id,
        },
        confidence: 'MEDIUM',
      }),
    );
  }
  return {
    meta,
    raw: [o.raw],
    records,
    notes: [
      `NYC DOT's list dates from ${NYC_LOW_BRIDGES_DATE}; "fits" verdicts resting on it are warnings until re-verified.`,
      'It covers the limited-access highway system only, not local streets.',
      ...(unusable ? [`${unusable} placemarks had no coordinates.`] : []),
    ],
  };
}
