import type { AdvertiserCategory, LngLat, ServiceKind, SponsoredListingCreate, SponsoredListingRecord } from '@drayvision/shared';
import type { FastifyInstance } from 'fastify';

/** Near the fixture terminal (fac-1, Corbin St gate at -74.1, 40.67). */
export const NEAR_PORT: LngLat = { lng: -74.1, lat: 40.67 };
export const PORT_BBOX = '-74.2,40.6,-74.0,40.75';

/** The services each category typically offers (so a listing shows up in the matching directory kind). */
export const CATEGORY_SERVICES: Record<AdvertiserCategory, ServiceKind[]> = {
  TRUCK_STOP: ['FUEL', 'PARKING'],
  FUEL_CARD: ['FUEL'],
  CONTAINER_YARD: ['YARD'],
  CHASSIS_PROVIDER: ['YARD'],
  TRUCK_PARKING: ['PARKING'],
  REPAIR_SERVICE: ['REPAIR'],
  MOBILE_MECHANIC: ['REPAIR'],
  TIRE_SERVICE: ['TIRE'],
  WAREHOUSE: ['YARD'],
  TRUCK_SERVICE: ['REPAIR', 'TIRE'],
};

export function listingInput(over: Partial<SponsoredListingCreate> & { advertiser_id: string; category: AdvertiserCategory }): SponsoredListingCreate {
  return {
    business_name: `${over.category} business`,
    services: CATEGORY_SERVICES[over.category],
    location: { lng: NEAR_PORT.lng + 0.004, lat: NEAR_PORT.lat + 0.002 },
    address: '1 Sponsor Way, Newark, NJ',
    phone: '+1 973 555 0100',
    website_url: 'https://example.com/sponsor',
    description: 'Fixture listing.',
    attributes: [{ key: 'TRUCK_PARKING_SPACES', value: 40 }],
    active_from: '2026-01-01T00:00:00.000Z',
    active_to: '2027-12-31T00:00:00.000Z',
    ...over,
  };
}

export async function seedAdvertiser(app: FastifyInstance, id = 'adv-1', name = `Advertiser ${id}`): Promise<void> {
  const r = await app.inject({ method: 'POST', url: '/advertising/advertisers', payload: { id, name } });
  if (r.statusCode !== 201) throw new Error(`seedAdvertiser failed: ${r.statusCode} ${r.body}`);
}

export async function seedListing(app: FastifyInstance, input: SponsoredListingCreate): Promise<SponsoredListingRecord> {
  const r = await app.inject({ method: 'POST', url: '/advertising/listings', payload: input });
  if (r.statusCode !== 201) throw new Error(`seedListing failed: ${r.statusCode} ${r.body}`);
  return r.json();
}

/** One advertiser with one listing of every category, near the port (ids `lst-<CATEGORY>`). */
export async function seedEveryCategory(app: FastifyInstance, advertiserId = 'adv-all'): Promise<Record<AdvertiserCategory, SponsoredListingRecord>> {
  await seedAdvertiser(app, advertiserId);
  const out = {} as Record<AdvertiserCategory, SponsoredListingRecord>;
  const cats = Object.keys(CATEGORY_SERVICES) as AdvertiserCategory[];
  for (const [i, category] of cats.entries()) {
    out[category] = await seedListing(
      app,
      listingInput({ id: `lst-${category}`, advertiser_id: advertiserId, category, location: { lng: NEAR_PORT.lng + 0.002 * (i + 1), lat: NEAR_PORT.lat + 0.001 } }),
    );
  }
  return out;
}

export const phone = (id: string): Record<string, string> => ({ 'x-device-id': id });
