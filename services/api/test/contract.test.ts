/**
 * Contract tests: every API payload — for this phase and the later ones (routing, tolls, traffic,
 * cameras, facilities, ports (Phase 11), sponsored + directory + advertiser dashboard + metrics (Phase 12), health, errors) — validates against the shared schemas
 * in @drayvision/shared. If a handler drifts from the shared types, this fails.
 */
import {
  CurrentTrackingSchema,
  PortMaintenanceReportSchema,
  PortReportResultSchema,
  TerminalDetailSchema,
  TrackingPointsAckSchema,
  TrackingSessionSchema,
  TrackingStopResultSchema,
  WaitEstimateSchema,
  ContributionListSchema,
  ContributionSchema,
  ContributorStatusSchema,
  DestinationPreviewSchema,
  MaintenanceReportSchema,
  ModerationLogSchema,
  ModerationQueueSchema,
  OperatorFlagListSchema,
  OperatorFlagReceiptSchema,
  PhotoPolicySchema,
  PublicContributionListSchema,
  ApiErrorSchema,
  CamerasResponseSchema,
  CameraCorridorResponseSchema,
  CameraStillSchema,
  FacilitiesResponseSchema,
  FacilitySchema,
  HealthResponseSchema,
  MapUsageResponseSchema,
  RestrictionsResponseSchema,
  TileConfigSchema,
  PortsResponseSchema,
  ProfilesResponseSchema,
  RouteResponseSchema,
  SafetyValidateResponseSchema,
  SponsoredPinsResponseSchema,
  DirectoryResponseSchema,
  SponsoredListingDetailSchema,
  SponsoredInquiryResultSchema,
  SponsoredListingRecordSchema,
  AdvertiserDashboardSchema,
  AdvertiserSchema,
  MetricsSummarySchema,
  TollEstimateSchema,
  TrafficResponseSchema,
  TruckProfileSchema,
  type CompleteTruckProfile,
  EngineRouteSchema,
  type TollEstimate,
  type SpeedSegment,
  type TrafficItem,
} from '@drayvision/shared';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import type { EngineRoute, EngineRouteRequest, TollProvider } from '../src/providers/types.js';
import type { TrafficProvider } from '../src/providers/traffic/types.js';
import { auth, createProfile, DEPARTURE, destination, facility, hazard, origin, testApp } from './helpers.js';
import { listingInput, phone, PORT_BBOX, seedAdvertiser, seedListing } from './sponsoredFixtures.js';

const geometry = [
  [-74, 40.7],
  [-74, 40.71],
];

async function setup() {
  const bridge = hazard({ id: 'b', type: 'LOW_CLEARANCE', value: 4.4, location: { lng: -74, lat: 40.705 } });
  const { app } = testApp({ restrictions: [bridge] });
  const profile = await createProfile(app);
  return { app, profile };
}

const cases: Array<[string, (a: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, z.ZodTypeAny]> = [
  ['GET /health', ({ app }) => app.inject({ url: '/health' }).then((r) => r.json()), HealthResponseSchema],
  ['GET /profiles (Phase: profiles)', ({ app }) => app.inject({ url: '/profiles', headers: auth() }).then((r) => r.json()), ProfilesResponseSchema],
  ['GET /profiles/:id', ({ app, profile }) => app.inject({ url: `/profiles/${profile.id}`, headers: auth() }).then((r) => r.json()), TruckProfileSchema],
  [
    'GET /profiles/:id/versions/:v',
    ({ app, profile }) => app.inject({ url: `/profiles/${profile.id}/versions/1`, headers: auth() }).then((r) => r.json()),
    TruckProfileSchema,
  ],
  [
    'POST /route (Phase 4/5)',
    ({ app, profile }) =>
      app
        .inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: profile.id, departure_time: DEPARTURE, include_tolls: true } })
        .then((r) => r.json()),
    RouteResponseSchema,
  ],
  [
    'POST /safety/validate (Phase 5)',
    ({ app, profile }) => app.inject({ method: 'POST', url: '/safety/validate', headers: auth(), payload: { geometry, truck_profile_id: profile.id } }).then((r) => r.json()),
    SafetyValidateResponseSchema,
  ],
  [
    'POST /tolls (Phase 6)',
    ({ app, profile }) => app.inject({ method: 'POST', url: '/tolls', headers: auth(), payload: { geometry, truck_profile_id: profile.id, departure_time: DEPARTURE } }).then((r) => r.json()),
    TollEstimateSchema,
  ],
  ['GET /traffic (Phase 7)', ({ app }) => app.inject({ url: '/traffic?bbox=-74.2,40.6,-73.9,40.8' }).then((r) => r.json()), TrafficResponseSchema],
  ['GET /cameras (Phase 8)', ({ app }) => app.inject({ url: '/cameras?bbox=-74.2,40.6,-73.9,40.8' }).then((r) => r.json()), CamerasResponseSchema],
  [
    'POST /cameras/corridor (Phase 8)',
    ({ app }) => app.inject({ method: 'POST', url: '/cameras/corridor', payload: { geometry: [[-74.0, 40.7], [-74.0, 40.72]] } }).then((r) => r.json()),
    CameraCorridorResponseSchema,
  ],
  ['GET /cameras/:id/still (Phase 8)', ({ app }) => app.inject({ url: '/cameras/mock%3Anorth-a/still' }).then((r) => r.json()), CameraStillSchema],
  ['CAMERA_NOT_REGISTERED error', ({ app }) => app.inject({ url: '/cameras/nobody%3Acam/still' }).then((r) => r.json()), ApiErrorSchema],
  ['CAMERA_LINK_ONLY error', ({ app }) => app.inject({ url: '/cameras/fixture-link%3Acam-link/still' }).then((r) => r.json()), ApiErrorSchema],
  ['GET /facilities (Phase 9/10)', ({ app }) => app.inject({ url: '/facilities' }).then((r) => r.json()), FacilitiesResponseSchema],
  ['GET /facilities/:id', ({ app }) => app.inject({ url: `/facilities/${facility.id}` }).then((r) => r.json()), FacilitySchema],
  ['GET /ports', ({ app }) => app.inject({ url: '/ports' }).then((r) => r.json()), PortsResponseSchema],
  [
    'GET /sponsored?context=&bbox= (Phase 12 pins)',
    async ({ app }) => {
      await seedAdvertiser(app, 'adv-c');
      await seedListing(app, listingInput({ id: 'lst-c', advertiser_id: 'adv-c', category: 'CONTAINER_YARD' }));
      return (await app.inject({ url: `/sponsored?context=PORT_MOVE&bbox=${PORT_BBOX}`, headers: phone('d1') })).json();
    },
    SponsoredPinsResponseSchema,
  ],
  [
    'GET /services/search (Phase 12 directory)',
    async ({ app }) => {
      await seedAdvertiser(app, 'adv-c');
      await seedListing(app, listingInput({ id: 'lst-c', advertiser_id: 'adv-c', category: 'TRUCK_STOP' }));
      return (await app.inject({ url: '/services/search?kind=FUEL&near=-74.1,40.67', headers: phone('d1') })).json();
    },
    DirectoryResponseSchema,
  ],
  [
    'GET /sponsored/listings/:id (Phase 12 detail)',
    async ({ app }) => {
      await seedAdvertiser(app, 'adv-c');
      await seedListing(app, listingInput({ id: 'lst-c', advertiser_id: 'adv-c', category: 'REPAIR_SERVICE' }));
      return (await app.inject({ url: '/sponsored/listings/lst-c?context=FACILITY_VIEW', headers: phone('d1') })).json();
    },
    SponsoredListingDetailSchema,
  ],
  [
    'POST /sponsored/listings/:id/inquiries (Phase 12)',
    async ({ app }) => {
      await seedAdvertiser(app, 'adv-c');
      await seedListing(app, listingInput({ id: 'lst-c', advertiser_id: 'adv-c', category: 'MOBILE_MECHANIC' }));
      return (
        await app.inject({ method: 'POST', url: '/sponsored/listings/lst-c/inquiries', headers: phone('d1'), payload: { kind: 'CALL', context: 'BREAKDOWN', vehicle_state: 'PARKED' } })
      ).json();
    },
    SponsoredInquiryResultSchema,
  ],
  [
    'POST /advertising/listings (Phase 12 ops)',
    async ({ app }) => {
      await seedAdvertiser(app, 'adv-c');
      return seedListing(app, listingInput({ id: 'lst-c', advertiser_id: 'adv-c', category: 'TIRE_SERVICE' }));
    },
    SponsoredListingRecordSchema,
  ],
  ['POST /advertising/advertisers (Phase 12 ops)', ({ app }) => app.inject({ method: 'POST', url: '/advertising/advertisers', payload: { name: 'Acme Tires' } }).then((r) => r.json()), AdvertiserSchema],
  [
    'GET /advertiser/dashboard (Phase 12)',
    async ({ app }) => {
      await seedAdvertiser(app, 'adv-c');
      await seedListing(app, listingInput({ id: 'lst-c', advertiser_id: 'adv-c', category: 'CONTAINER_YARD' }));
      await app.inject({ url: `/sponsored?context=PORT_MOVE&bbox=${PORT_BBOX}`, headers: phone('d1') });
      return (await app.inject({ url: '/advertiser/dashboard?from=2026-11-01&to=2026-11-30', headers: { 'x-advertiser-id': 'adv-c' } })).json();
    },
    AdvertiserDashboardSchema,
  ],
  ['GET /metrics/summary (Phase 12)', ({ app }) => app.inject({ url: '/metrics/summary?month=2026-11' }).then((r) => r.json()), MetricsSummarySchema],
  ['GET /tiles/config (map)', ({ app }) => app.inject({ url: '/tiles/config' }).then((r) => r.json()), TileConfigSchema],
  ['GET /restrictions (hazards layer)', ({ app }) => app.inject({ url: '/restrictions?bbox=-75,40,-73,41' }).then((r) => r.json()), RestrictionsResponseSchema],
  ['GET /usage/maps/me (debug panel)', ({ app }) => app.inject({ url: '/usage/maps/me', headers: { 'x-device-id': 'd1' } }).then((r) => r.json()), MapUsageResponseSchema],
  ['GET /usage/maps (reconciliation)', ({ app }) => app.inject({ url: '/usage/maps' }).then((r) => r.json()), MapUsageResponseSchema],
  // Error payloads are part of the contract too.
  ['PROFILE_INCOMPLETE error', async ({ app }) => {
    const draft = (await app.inject({ method: 'POST', url: '/profiles', headers: auth(), payload: { name: 'draft' } })).json();
    return (await app.inject({ method: 'POST', url: '/route', headers: auth(), payload: { origin, destination_coords: destination, truck_profile_id: draft.id, departure_time: DEPARTURE } })).json();
  }, ApiErrorSchema],
  ['VERSION_CONFLICT error', ({ app, profile }) => app.inject({ method: 'PATCH', url: `/profiles/${profile.id}`, headers: auth(), payload: { expected_version: 9, name: 'x' } }).then((r) => r.json()), ApiErrorSchema],
  ['GET /facilities/:id/preview (Phase 9/10)', ({ app }) => app.inject({ url: `/facilities/${facility.id}/preview` }).then((r) => r.json()), DestinationPreviewSchema],
  ['GET /contributor/me (Phase 10)', ({ app }) => app.inject({ url: '/contributor/me', headers: auth() }).then((r) => r.json()), ContributorStatusSchema],
  ['GET /contributions/photo-policy (Phase 10)', ({ app }) => app.inject({ url: `/contributions/photo-policy?facility_id=${facility.id}&lng=-74.1&lat=40.7` }).then((r) => r.json()), PhotoPolicySchema],
  [
    'POST /contributions/notes (Phase 10)',
    ({ app }) => app.inject({ method: 'POST', url: '/contributions/notes', headers: auth(), payload: { facility_id: facility.id, free_text: 'Lane 2 for empties', vehicle_state: 'PARKED' } }).then((r) => r.json()),
    ContributionSchema,
  ],
  [
    'POST /facilities/:id/conditions (Phase 10)',
    ({ app }) => app.inject({ method: 'POST', url: `/facilities/${facility.id}/conditions`, headers: auth(), payload: { kind: 'CONSTRUCTION', vehicle_state: 'PARKED' } }).then((r) => r.json()),
    ContributionSchema,
  ],
  ['NOT_PARKED error (Phase 10)', ({ app }) => app.inject({ method: 'POST', url: `/facilities/${facility.id}/conditions`, headers: auth(), payload: { kind: 'CONSTRUCTION' } }).then((r) => r.json()), ApiErrorSchema],
  ['GET /contributions/mine (Phase 10)', ({ app }) => app.inject({ url: '/contributions/mine', headers: auth() }).then((r) => r.json()), ContributionListSchema],
  ['GET /facilities/:id/contributions/open (Phase 10)', ({ app }) => app.inject({ url: `/facilities/${facility.id}/contributions/open`, headers: auth() }).then((r) => r.json()), PublicContributionListSchema],
  [
    'POST /facilities/:id/operator-flags (Phase 10)',
    ({ app }) =>
      app
        .inject({ method: 'POST', url: `/facilities/${facility.id}/operator-flags`, payload: { organization: 'Fixture Terminal Ops', contact: 'ops@example.com', contribution_id: null, reason: 'INACCURATE', details: 'The gate hours shown are out of date.' } })
        .then((r) => r.json()),
    OperatorFlagReceiptSchema,
  ],
  ['GET /moderation/queue (Phase 10)', ({ app }) => app.inject({ url: '/moderation/queue' }).then((r) => r.json()), ModerationQueueSchema],
  ['GET /moderation/operator-flags (Phase 10)', ({ app }) => app.inject({ url: '/moderation/operator-flags' }).then((r) => r.json()), OperatorFlagListSchema],
  ['GET /moderation/log (Phase 10)', ({ app }) => app.inject({ url: '/moderation/log' }).then((r) => r.json()), ModerationLogSchema],
  ['POST /moderation/maintenance (Phase 10)', ({ app }) => app.inject({ method: 'POST', url: '/moderation/maintenance' }).then((r) => r.json()), MaintenanceReportSchema],
  ['GET /ports/terminals/:id (Phase 11)', ({ app }) => app.inject({ url: `/ports/terminals/${facility.id}` }).then((r) => r.json()), TerminalDetailSchema],
  ['GET /ports/terminals/:id/wait (Phase 11)', ({ app }) => app.inject({ url: `/ports/terminals/${facility.id}/wait` }).then((r) => r.json()), WaitEstimateSchema],
  ['GET /facilities/:id/preview?move= (Phase 11)', ({ app }) => app.inject({ url: `/facilities/${facility.id}/preview?move=import-pickup` }).then((r) => r.json()), DestinationPreviewSchema],
  [
    'POST /ports/terminals/:id/gate-events (Phase 11)',
    ({ app }) => app.inject({ method: 'POST', url: `/ports/terminals/${facility.id}/gate-events`, headers: auth(), payload: { kind: 'ARRIVED_AT_GATE', vehicle_state: 'PARKED' } }).then((r) => r.json()),
    PortReportResultSchema,
  ],
  [
    'POST /ports/terminals/:id/wait-reports (Phase 11)',
    ({ app }) => app.inject({ method: 'POST', url: `/ports/terminals/${facility.id}/wait-reports`, headers: auth(), payload: { wait_minutes: 35, vehicle_state: 'PARKED' } }).then((r) => r.json()),
    PortReportResultSchema,
  ],
  [
    'POST /ports/terminals/:id/wait-corrections (Phase 11)',
    ({ app }) => app.inject({ method: 'POST', url: `/ports/terminals/${facility.id}/wait-corrections`, headers: auth(), payload: { kind: 'STOPPED', vehicle_state: 'PARKED' } }).then((r) => r.json()),
    PortReportResultSchema,
  ],
  [
    'POST /port-tracking/sessions (Phase 11)',
    ({ app }) => app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: facility.id, move_id: 'import-pickup', consent: true } }).then((r) => r.json()),
    TrackingSessionSchema,
  ],
  [
    'GET /port-tracking/sessions/current (Phase 11)',
    async ({ app }) => {
      await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: facility.id, consent: true } });
      return (await app.inject({ url: '/port-tracking/sessions/current', headers: auth() })).json();
    },
    CurrentTrackingSchema,
  ],
  [
    'POST /port-tracking/sessions/:id/points (Phase 11)',
    async ({ app }) => {
      const s = (await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: facility.id, consent: true } })).json();
      const points = [{ t: new Date(Date.parse(s.started_at) + 30_000).toISOString(), lng: -74.1, lat: 40.671, accuracy_m: 6 }];
      return (await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/points`, headers: auth(), payload: { points } })).json();
    },
    TrackingPointsAckSchema,
  ],
  [
    'POST /port-tracking/sessions/:id/stop (Phase 11)',
    async ({ app }) => {
      const s = (await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: facility.id, consent: true } })).json();
      return (await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/stop`, headers: auth() })).json();
    },
    TrackingStopResultSchema,
  ],
  [
    'TRACKING_ENDED error (Phase 11)',
    async ({ app }) => {
      const s = (await app.inject({ method: 'POST', url: '/port-tracking/sessions', headers: auth(), payload: { terminal_id: facility.id, consent: true } })).json();
      await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/stop`, headers: auth() });
      return (await app.inject({ method: 'POST', url: `/port-tracking/sessions/${s.id}/points`, headers: auth(), payload: { points: [{ t: s.started_at, lng: -74.1, lat: 40.67 }] } })).json();
    },
    ApiErrorSchema,
  ],
  ['POST /ports/maintenance (Phase 11)', ({ app }) => app.inject({ method: 'POST', url: '/ports/maintenance' }).then((r) => r.json()), PortMaintenanceReportSchema],
  ['NOT_IMPLEMENTED error (live provider shell)', () => {
    const { app } = testApp({ config: { auth: { mode: 'token' } } });
    return app.inject({ url: '/profiles', headers: auth() }).then((r) => r.json());
  }, ApiErrorSchema],
];

describe('every API payload validates against the shared schemas', () => {
  it.each(cases)('%s', async (_name, call, schema) => {
    const payload = await call(await setup());
    const parsed = schema.safeParse(payload);
    if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues.slice(0, 5), null, 2));
    expect(parsed.success).toBe(true);
  });
});

describe('compile-time: provider and handler types ARE the shared types (checked by `npm run typecheck`)', () => {
  it('routing engines only ever receive a complete profile', () => {
    expectTypeOf<EngineRouteRequest['profile']>().toEqualTypeOf<CompleteTruckProfile>();
    expectTypeOf<CompleteTruckProfile['height_m']>().toEqualTypeOf<number>();
    expectTypeOf<CompleteTruckProfile['weight_kg']>().toEqualTypeOf<number>();
  });

  it('engine output uses the shared Maneuver shape', () => {
    expectTypeOf<EngineRoute>().toEqualTypeOf<z.infer<typeof EngineRouteSchema>>();
  });

  it('toll and traffic providers produce shared types', () => {
    expectTypeOf<Parameters<TollProvider['estimate']>[1]>().toEqualTypeOf<CompleteTruckProfile>();
    expectTypeOf<Awaited<ReturnType<TollProvider['estimate']>>['transponders_applied']>().toEqualTypeOf<TollEstimate['transponders_applied']>();
    expectTypeOf<Awaited<ReturnType<TrafficProvider['getIncidents']>>>().toEqualTypeOf<TrafficItem[]>();
    expectTypeOf<Awaited<ReturnType<TrafficProvider['getSpeeds']>>>().toEqualTypeOf<SpeedSegment[]>();
  });
});
