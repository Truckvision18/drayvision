import { feetToMetres, HazardSchema, poundsToKg, type Hazard, type HazardInput } from '@drayvision/shared';
import { inBBox, type AdapterResult, type BBox, type RawFile, type SourceMeta } from './types.js';

/**
 * OpenStreetMap restriction tags — the LOWEST-confidence source (priority 3).
 *
 * Input: GeoJSON sequence of road ways exported from the dated extract with osmium-tool:
 *   osmium tags-filter <extract.pbf> w/maxheight w/maxheight:physical w/maxweight w/hgv w/maxlength \
 *     w/maxwidth w/hazmat w/tunnel w/covered -o restr.pbf
 *   osmium export restr.pbf -f geojsonseq --geometry-types=linestring -a type,id -o restr.geojsonseq
 *
 * Records keep the way geometry, so a route matches only when it travels ALONG the restricted
 * way (crossing it or passing over it does not count). Confidence is LOW: OSM tags can REJECT a
 * route but never clear one on their own (safety.minConfidenceToClear).
 *
 * KNOWN GAP: OSM bridge-clearance and truck-restriction coverage is incomplete. A way without
 * these tags is NOT evidence that the road is open to, or fits, a truck.
 */
const ROADS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service', 'living_street',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);

/** OSM length values (maxheight / maxwidth / maxlength) → metres. Null if unparseable. */
export function osmLength(raw: string): number | null {
  const v = raw.trim().toLowerCase();
  let m = /^(\d+(?:\.\d+)?)\s*(?:m)?$/.exec(v);
  if (m) return Number(m[1]);
  m = /^(\d+)\s*(?:'|ft|feet)\s*(?:(\d+(?:\.\d+)?)\s*(?:"|in|inch(?:es)?)?)?$/.exec(v);
  if (m) {
    const inches = m[2] === undefined ? 0 : Number(m[2]);
    return inches < 12 ? feetToMetres(Number(m[1]) + inches / 12) : null;
  }
  return null;
}

/** OSM maxweight → kg. Default unit is metric tonnes; st = short ton, lt = long ton, lbs. */
export function osmWeight(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(t|st|lt|kg|lbs?|tons?)?$/.exec(raw.trim().toLowerCase());
  if (!m) return null;
  const n = Number(m[1]);
  switch (m[2]) {
    case undefined:
    case 't':
      return n * 1000;
    case 'st':
    case 'ton':
    case 'tons':
      return poundsToKg(n * 2000);
    case 'lt':
      return poundsToKg(n * 2240);
    case 'kg':
      return n;
    default:
      return poundsToKg(n); // lb / lbs
  }
}

export function osmSourceMeta(raw: RawFile, region: string, extractDate: string): SourceMeta {
  return {
    source_id: 'osm-tags',
    source_name: 'OpenStreetMap restriction tags',
    source_kind: 'OSM',
    dataset_version: `OSM ${region} extract ${extractDate}`,
    url: raw.url,
    retrieved_at: raw.retrieved_at,
    rights_id: 'osm',
  };
}

interface Feature {
  geometry?: { type?: string; coordinates?: Array<[number, number]> };
  properties?: Record<string, unknown>;
}

export function osmRecords(geojsonseq: string, o: { bbox: BBox; raw: RawFile; region: string; extractDate: string }): AdapterResult {
  const meta = osmSourceMeta(o.raw, o.region, o.extractDate);
  const records: Hazard[] = [];
  let unparsed = 0;
  for (const line of geojsonseq.split('\n')) {
    const text = line.replace(/^\x1e/, '').trim();
    if (!text) continue;
    const f = JSON.parse(text) as Feature;
    const coords = f.geometry?.type === 'LineString' ? f.geometry.coordinates ?? [] : [];
    const tags = (f.properties ?? {}) as Record<string, string>;
    if (coords.length < 2 || !ROADS.has(tags.highway ?? '')) continue;
    if (!coords.some(([x, y]) => inBBox(o.bbox, x, y))) continue;
    const wayId = String(tags['@id'] ?? '').replace(/^w/, '');
    if (!wayId) continue;
    const mid = coords[Math.floor(coords.length / 2)]!;
    const name = tags.name ?? tags.ref ?? `way ${wayId}`;
    const base = (kind: string): Omit<HazardInput, 'type' | 'value' | 'description'> => ({
      id: `osm-w${wayId}-${kind}`,
      location: { lng: mid[0], lat: mid[1] },
      geometry: coords.map(([x, y]) => [x, y] as [number, number]),
      applies: 'ALONG',
      structure: tags.bridge || tags.tunnel ? { id: `osm-way-${wayId}`, name: tags.name ?? null, carried: null, crossed: null } : null,
      provenance: {
        source_id: meta.source_id,
        source_name: meta.source_name,
        source_kind: 'OSM',
        source_date: o.extractDate,
        dataset_version: meta.dataset_version,
        source_record_id: `way/${wayId}`,
        retrieved_at: meta.retrieved_at,
        url: `https://www.openstreetmap.org/way/${wayId}`,
        rights_id: meta.rights_id,
      },
      confidence: 'LOW',
    });
    const push = (r: HazardInput) => records.push(HazardSchema.parse(r));

    // Clearance: the lower of maxheight and maxheight:physical. "below_default" = lower than the legal default, value unknown.
    const heights = [tags.maxheight, tags['maxheight:physical']].filter((v): v is string => typeof v === 'string');
    const special = heights.map((h) => h.trim().toLowerCase());
    const parsed = heights.map(osmLength).filter((v): v is number => v !== null);
    if (parsed.length) {
      push({ ...base('maxheight'), type: 'LOW_CLEARANCE', value: Math.min(...parsed), description: `${name}: maxheight ${heights.join(' / ')} (OSM)` });
    } else if (special.includes('below_default')) {
      push({ ...base('maxheight'), type: 'UNKNOWN_CLEARANCE', value: null, description: `${name}: clearance below the legal default, value unknown (OSM)` });
    } else if (heights.length && !special.every((v) => v === 'none' || v === 'default')) {
      unparsed++;
      push({ ...base('maxheight'), type: 'UNKNOWN_CLEARANCE', value: null, description: `${name}: unreadable maxheight "${heights.join(' / ')}" (OSM)` });
    } else if (!heights.length && (['yes', 'building_passage', 'covered'].includes(tags.tunnel ?? '') || tags.covered === 'yes')) {
      push({ ...base('tunnel'), type: 'UNKNOWN_CLEARANCE', value: null, description: `${name}: tunnel / covered road with no clearance tagged (OSM)` });
    }

    if (tags.maxweight) {
      const kg = osmWeight(tags.maxweight);
      if (kg !== null) push({ ...base('maxweight'), type: 'WEIGHT_LIMIT', value: Math.round(kg), description: `${name}: maxweight ${tags.maxweight} (OSM)` });
      else if (tags.maxweight !== 'none') {
        unparsed++;
        push({ ...base('maxweight'), type: 'UNKNOWN_WEIGHT_LIMIT', value: null, description: `${name}: unreadable maxweight "${tags.maxweight}" (OSM)` });
      }
    }
    for (const [tag, restriction] of [['maxlength', 'MAX_LENGTH'], ['maxwidth', 'MAX_WIDTH']] as const) {
      const v = tags[tag] ? osmLength(tags[tag]) : null;
      if (v !== null) push({ ...base(tag), type: 'TRUCK_RESTRICTION', restriction, value: v, description: `${name}: ${tag} ${tags[tag]} (OSM)` });
    }
    if (tags.hgv === 'no') push({ ...base('hgv'), type: 'TRUCK_RESTRICTION', restriction: 'NO_TRUCKS', value: null, description: `${name}: no trucks (OSM hgv=no)` });
    else if (['destination', 'delivery', 'local'].includes(tags.hgv ?? '')) {
      push({ ...base('hgv'), type: 'ADVISORY', value: null, description: `${name}: trucks for local delivery only (OSM hgv=${tags.hgv})` });
    }
    if (tags.hazmat === 'no') push({ ...base('hazmat'), type: 'HAZMAT_RESTRICTION', value: null, hazmat_classes: [], description: `${name}: no hazardous materials (OSM hazmat=no)` });
  }
  return {
    meta,
    raw: [o.raw],
    records,
    notes: [
      'OSM bridge-clearance and truck-restriction coverage is incomplete: an untagged road is not evidence that it is open to, or fits, a truck.',
      ...(unparsed ? [`${unparsed} OSM values were unreadable and recorded as UNKNOWN (reject).`] : []),
    ],
  };
}
