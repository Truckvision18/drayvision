import type { LngLat, StreetImageProvider } from '@drayvision/shared';
import type { MeteredProvider } from '../../../config/index.js';
import type { BinaryResource } from '../types.js';
import type { ImageryProvider, StreetLevelImage } from './types.js';

// 1x1 PNG: the mock image body.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

/**
 * Development / test imagery. `images(coords)` decides what "coverage" looks like; by default one
 * image 10 m north of the target, captured on a fixed date and labelled as mock data.
 */
export class MockImagery implements ImageryProvider {
  readonly rightsId: string;
  readonly searchMeter: MeteredProvider;
  readonly imageMeter: MeteredProvider;
  constructor(
    readonly name: StreetImageProvider = 'mock',
    private readonly images: (coords: LngLat) => StreetLevelImage[] = (c) => [mockStreetImage(c)],
    opts: { rightsId?: string; searchMeter?: MeteredProvider; imageMeter?: MeteredProvider } = {},
  ) {
    this.rightsId = opts.rightsId ?? 'osm'; // mocks reuse an always-present rights entry, like the other mock providers
    this.searchMeter = opts.searchMeter ?? 'mapillary';
    this.imageMeter = opts.imageMeter ?? 'mapillary';
  }
  async getStreetLevel(coords: LngLat): Promise<StreetLevelImage[]> {
    return this.images(coords);
  }
  async fetchImage(): Promise<BinaryResource> {
    return { contentType: 'image/png', body: PNG };
  }
}

export function mockStreetImage(c: LngLat, over: Partial<StreetLevelImage> = {}): StreetLevelImage {
  return {
    id: 'mock-1',
    url: 'mock://street/mock-1',
    attribution: { text: 'Mock imagery (development only)', link_url: null, creator: null },
    license: null,
    captured_at: '2026-06-01T15:00:00.000Z',
    captured_precision: 'DAY',
    location: { lng: c.lng, lat: c.lat + 0.00009 }, // ~10 m north
    heading_deg: 180,
    ...over,
  };
}
