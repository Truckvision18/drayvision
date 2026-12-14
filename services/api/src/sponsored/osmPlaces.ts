import { ServicePlaceSchema, type LngLat, type ServiceKind, type ServicePlace, type TruckAttributeInput } from '@drayvision/shared';

/**
 * OpenStreetMap → organic service places (Phase 12). Pure: GeoJSON features in (an osmium /
 * Overpass export), `ServicePlace` records out. Only places tagged as truck-relevant qualify —
 * we don't guess that an ordinary gas station or car repair shop takes a 53' rig:
 *
 *   FUEL     amenity=fuel with hgv=yes|designated, or fuel:HGV_diesel=yes
 *   PARKING  amenity=parking with hgv=yes|designated (designated → safety-relevant),
 *            highway=rest_area|services unless hgv=no (a legal place to stop → safety-relevant)
 *   REPAIR   shop=truck_repair
 *   TIRE     shop=tyres with hgv=yes|designated
 *   (YARD    no reliable OSM tag — container yards come from verified directory entries only)
 *
 * Attributes come straight from tags (fuel:diesel, fuel:adblue, opening_hours=24/7, capacity:hgv)
 * and are shown as "From OpenStreetMap". Every record names OSM, its element and the rights entry.
 */

export interface OsmFeature {
  type?: string;
  id?: string | number;
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown> | null;
}

const TRUCKS = new Set(['yes', 'designated']);

/** "node/123", "n123" or properties["@id"] → { type, id }. */
function elementOf(f: OsmFeature): { type: 'node' | 'way' | 'relation'; id: string } | null {
  const raw = String(f.properties?.['@id'] ?? f.id ?? '');
  const long = /^(node|way|relation)\/(\d+)$/.exec(raw);
  if (long) return { type: long[1] as 'node' | 'way' | 'relation', id: long[2]! };
  const short = /^([nwr])(\d+)$/.exec(raw);
  if (short) return { type: ({ n: 'node', w: 'way', r: 'relation' } as const)[short[1] as 'n' | 'w' | 'r'], id: short[2]! };
  return null;
}

/** A point for the place: the node itself, or the average of an area's outer ring. */
function pointOf(geometry: OsmFeature['geometry']): LngLat | null {
  if (!geometry) return null;
  const c = geometry.coordinates;
  const ring = (pts: unknown): LngLat | null => {
    if (!Array.isArray(pts) || pts.length === 0) return null;
    let x = 0;
    let y = 0;
    for (const p of pts as number[][]) {
      x += p[0]!;
      y += p[1]!;
    }
    return { lng: Math.round((x / pts.length) * 1e6) / 1e6, lat: Math.round((y / pts.length) * 1e6) / 1e6 };
  };
  switch (geometry.type) {
    case 'Point':
      return Array.isArray(c) && typeof c[0] === 'number' && typeof c[1] === 'number' ? { lng: c[0], lat: c[1] } : null;
    case 'LineString':
      return ring(c);
    case 'Polygon':
      return Array.isArray(c) ? ring(c[0]) : null;
    case 'MultiPolygon':
      return Array.isArray(c) && Array.isArray(c[0]) ? ring((c[0] as unknown[])[0]) : null;
    default:
      return null;
  }
}

const tag = (t: Record<string, unknown>, k: string): string | null => (typeof t[k] === 'string' ? (t[k] as string) : null);

export function classify(tags: Record<string, unknown>): { kinds: ServiceKind[]; safety_relevant: boolean } {
  const kinds = new Set<ServiceKind>();
  let safety = false;
  const hgv = tag(tags, 'hgv');
  const amenity = tag(tags, 'amenity');
  const highway = tag(tags, 'highway');
  const shop = tag(tags, 'shop');
  if (amenity === 'fuel' && ((hgv !== null && TRUCKS.has(hgv)) || tag(tags, 'fuel:HGV_diesel') === 'yes')) kinds.add('FUEL');
  if (amenity === 'parking' && hgv !== null && TRUCKS.has(hgv)) {
    kinds.add('PARKING');
    if (hgv === 'designated') safety = true;
  }
  if ((highway === 'rest_area' || highway === 'services') && hgv !== 'no') {
    kinds.add('PARKING');
    safety = true;
  }
  if (shop === 'truck_repair') kinds.add('REPAIR');
  if (shop === 'tyres' && hgv !== null && TRUCKS.has(hgv)) kinds.add('TIRE');
  return { kinds: [...kinds], safety_relevant: safety };
}

function attributesOf(tags: Record<string, unknown>): TruckAttributeInput[] {
  const out: TruckAttributeInput[] = [];
  if (tag(tags, 'fuel:diesel') === 'yes' || tag(tags, 'fuel:HGV_diesel') === 'yes') out.push({ key: 'DIESEL', value: true });
  if (tag(tags, 'fuel:adblue') === 'yes') out.push({ key: 'DEF', value: true });
  if (tag(tags, 'opening_hours') === '24/7') out.push({ key: 'OPEN_24_HOURS', value: true });
  const cap = tag(tags, 'capacity:hgv');
  if (cap !== null && /^\d+$/.test(cap)) out.push({ key: 'TRUCK_PARKING_SPACES', value: Number(cap) });
  return out;
}

function addressOf(tags: Record<string, unknown>): string | null {
  const street = [tag(tags, 'addr:housenumber'), tag(tags, 'addr:street')].filter(Boolean).join(' ');
  const parts = [street, tag(tags, 'addr:city'), tag(tags, 'addr:state')].filter((x): x is string => !!x);
  return parts.length > 0 ? parts.join(', ') : null;
}

const FALLBACK_NAME: Record<ServiceKind, string> = {
  FUEL: 'Truck fuel (unnamed in OpenStreetMap)',
  PARKING: 'Truck parking (unnamed in OpenStreetMap)',
  REPAIR: 'Truck repair (unnamed in OpenStreetMap)',
  TIRE: 'Truck tires (unnamed in OpenStreetMap)',
  YARD: 'Yard (unnamed in OpenStreetMap)',
};

/** Truck-relevant OSM features → service places, sorted by id. Anything else is skipped. */
export function osmServicePlaces(features: readonly OsmFeature[], retrievedAt: string): { places: ServicePlace[]; skipped: number } {
  const byId = new Map<string, ServicePlace>();
  let skipped = 0;
  for (const f of features) {
    const tags = f.properties ?? {};
    const el = elementOf(f);
    const location = pointOf(f.geometry);
    const { kinds, safety_relevant } = classify(tags);
    if (!el || !location || kinds.length === 0) {
      skipped++;
      continue;
    }
    const place = ServicePlaceSchema.parse({
      id: `osm-${el.type}-${el.id}`,
      name: tag(tags, 'name') ?? tag(tags, 'brand') ?? FALLBACK_NAME[kinds[0]!],
      kinds,
      location,
      address: addressOf(tags),
      attributes: attributesOf(tags),
      safety_relevant,
      provenance: {
        source: 'OpenStreetMap',
        source_url: `https://www.openstreetmap.org/${el.type}/${el.id}`,
        rights_id: 'osm',
        retrieved_at: retrievedAt,
        source_record_id: `${el.type}/${el.id}`,
      },
    });
    byId.set(place.id, place);
  }
  return { places: [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1)), skipped };
}
