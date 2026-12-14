import { describe, expect, it } from 'vitest';
import { classify, osmServicePlaces, type OsmFeature } from '../src/sponsored/osmPlaces.js';
import { ServicePlaces } from '../src/sponsored/places.js';

const node = (id: number, tags: Record<string, string>, lng = -74.1, lat = 40.67): OsmFeature => ({
  type: 'Feature',
  id: `node/${id}`,
  geometry: { type: 'Point', coordinates: [lng, lat] },
  properties: tags,
});

describe('Phase 12: OSM → organic service places', () => {
  it('keeps only places tagged as truck-relevant, and never guesses', () => {
    expect(classify({ amenity: 'fuel' }).kinds).toEqual([]); // an ordinary gas station
    expect(classify({ amenity: 'fuel', hgv: 'yes' }).kinds).toEqual(['FUEL']);
    expect(classify({ amenity: 'fuel', 'fuel:HGV_diesel': 'yes' }).kinds).toEqual(['FUEL']);
    expect(classify({ amenity: 'parking' }).kinds).toEqual([]);
    expect(classify({ amenity: 'parking', hgv: 'yes' })).toEqual({ kinds: ['PARKING'], safety_relevant: false });
    expect(classify({ amenity: 'parking', hgv: 'designated' })).toEqual({ kinds: ['PARKING'], safety_relevant: true });
    expect(classify({ highway: 'rest_area' })).toEqual({ kinds: ['PARKING'], safety_relevant: true });
    expect(classify({ highway: 'rest_area', hgv: 'no' }).kinds).toEqual([]);
    expect(classify({ shop: 'truck_repair' }).kinds).toEqual(['REPAIR']);
    expect(classify({ shop: 'car_repair' }).kinds).toEqual([]);
    expect(classify({ shop: 'tyres' }).kinds).toEqual([]);
    expect(classify({ shop: 'tyres', hgv: 'yes' }).kinds).toEqual(['TIRE']);
  });

  it('builds valid, sourced records with tag attributes, and is deterministic', () => {
    const features: OsmFeature[] = [
      node(2, { amenity: 'fuel', hgv: 'yes', name: 'Doremus Diesel', 'fuel:diesel': 'yes', 'fuel:adblue': 'yes', opening_hours: '24/7', 'addr:housenumber': '100', 'addr:street': 'Doremus Ave', 'addr:city': 'Newark' }),
      {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [[[-74.2, 40.6], [-74.2, 40.62], [-74.18, 40.62], [-74.18, 40.6], [-74.2, 40.6]]] },
        properties: { '@id': 'w77', amenity: 'parking', hgv: 'designated', 'capacity:hgv': '60' },
      },
      node(3, { amenity: 'cafe', name: 'Not a truck place' }),
      node(4, { shop: 'truck_repair' }),
    ];
    const a = osmServicePlaces(features, '2026-12-01T00:00:00.000Z');
    expect(a.skipped).toBe(1);
    expect(a.places.map((p) => p.id)).toEqual(['osm-node-2', 'osm-node-4', 'osm-way-77']);
    const fuel = a.places[0]!;
    expect(fuel).toMatchObject({
      name: 'Doremus Diesel',
      kinds: ['FUEL'],
      address: '100 Doremus Ave, Newark',
      attributes: [{ key: 'DIESEL', value: true }, { key: 'DEF', value: true }, { key: 'OPEN_24_HOURS', value: true }],
      provenance: { source: 'OpenStreetMap', source_url: 'https://www.openstreetmap.org/node/2', rights_id: 'osm', source_record_id: 'node/2' },
    });
    const lot = a.places[2]!;
    expect(lot).toMatchObject({ name: 'Truck parking (unnamed in OpenStreetMap)', safety_relevant: true, attributes: [{ key: 'TRUCK_PARKING_SPACES', value: 60 }] });
    expect(lot.location.lng).toBeCloseTo(-74.192, 3);
    expect(a.places[1]!.name).toBe('Truck repair (unnamed in OpenStreetMap)');
    // The API loads the result as is.
    expect(ServicePlaces.of(a.places, 'test').records).toHaveLength(3);
    expect(JSON.stringify(osmServicePlaces([...features].reverse(), '2026-12-01T00:00:00.000Z'))).toBe(JSON.stringify(a));
  });
});
