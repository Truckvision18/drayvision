import {
  GateEventCreateSchema,
  TrackingStartSchema,
  WaitCorrectionCreateSchema,
  WaitReportCreateSchema,
  type GateEventCreate,
  type PortReportResult,
  type PortsResponse,
  type TerminalDetail,
  type TerminalSummary,
  type TrackingPoint,
  type TrackingSession,
  type TrackingStart,
  type WaitCorrectionCreate,
  type WaitEstimate,
  type WaitReportCreate,
  ConditionReportCreateSchema,
  ContributionSchema,
  NoteContributionCreateSchema,
  PhotoContributionCreateSchema,
  ValidationCreateSchema,
  type ConditionReportCreate,
  type Contribution,
  type ContributorStatus,
  type EntranceValidationResult,
  type LngLat,
  type NoteContributionCreate,
  type PhotoContributionCreate,
  type PhotoPolicy,
  type PublicContribution,
  type ValidationCreate,
  MAPTILER_ATTRIBUTION,
  OSM_ATTRIBUTION,
  isCompleteProfile,
  profileCompleteness,
  HazardReportCreateSchema,
  TruckProfileCreateSchema,
  TRAFFIC_DISCLAIMER,
  type CameraCorridorResponse,
  type CameraStill,
  type DestinationPreview,
  type DestinationResolveResponse,
  type TrafficCorridorResponse,
  TruckProfileSchema,
  type Facility,
  type Hazard,
  type HazardReport,
  type HazardReportCreate,
  type MapUsageResponse,
  type RouteRequest,
  type SponsoredListing,
  type SponsoredListingDetail,
  type AdvertiserCategory,
  type DirectoryItem,
  type DirectoryResponse,
  type DriverContext,
  type ServiceKind,
  ADVERTISER_CATEGORY_TEXT,
  DRIVER_CONTEXT_TEXT,
  SponsoredInquiryCreateSchema,
  type TileConfig,
  type TrafficItem,
  type RouteResponse,
  type TruckProfile,
  type TruckProfileCreate,
  type TruckProfileUpdate,
} from '@drayvision/shared';
import { ApiError, type DrayVisionApi, type LiveFeed } from '../src/api/client';
import type { KeyValueStore } from '../src/profiles/ProfileContext';
import { SHARING, destinationPreview, estimatedToll, lRoute, noWaitData, okStill, portMovePreview, response, terminalDetail, terminalSummary, unverifiedFacility } from './fixtures';

/**
 * In-memory stand-in for the DrayVision API with the SAME profile rules as the server:
 * versions bump on edit, stale edits get VERSION_CONFLICT, incomplete profiles can't route.
 */
export function fakeApi(initial: TruckProfile[] = []) {
  let profiles = [...initial];
  let n = 0;
  let clock = Date.parse('2026-11-06T12:00:00Z');
  const ts = () => new Date((clock += 1000)).toISOString();

  const trafficCorridor = jest.fn(
    async (): Promise<TrafficCorridorResponse> => ({ on_route: [], speeds: [], feeds: [], disclaimer: TRAFFIC_DISCLAIMER, as_of: '2026-11-30T21:00:00.000Z' }),
  );
  // Phase 8: no cameras on the route unless a test says so; any still asked for is a fresh image.
  const cameraCorridor = jest.fn(
    async (_geometry: RouteResponse['routes'][number]['geometry'], _fromAlongM: number): Promise<CameraCorridorResponse> => ({ cameras: [], registry_version: 'test-cameras-1', as_of: '2026-11-06T12:00:00.000Z' }),
  );
  const cameraStill = jest.fn(async (id: string): Promise<CameraStill> => okStill(id));
  // Phase 9: the facility directory + previews the fake API serves.
  const previews: Record<string, DestinationPreview> = {
    'fac-1': destinationPreview(),
    'fac-3': destinationPreview({
      facility: unverifiedFacility,
      target: { kind: 'ADDRESS_POINT', coords: unverifiedFacility.address_location!, entrance_id: null, street: null, message: 'Truck entrance not yet verified — navigating to address' },
      conditions: { status: 'NO_DATA', reports: [], max_age_s: 21_600, message: 'No data — we won’t guess.' },
    }),
  };
  const resolveDestination = jest.fn(async (q: string): Promise<DestinationResolveResponse> => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = Object.values(previews)
      .filter((p) => words.every((w) => `${p.facility.name} ${p.facility.street_address}`.toLowerCase().includes(w)))
      .map((p) => ({ facility_id: p.facility.id, name: p.facility.name, kind: p.facility.kind, street_address: p.facility.street_address, matched_on: 'ADDRESS' as const, target_kind: p.target.kind }));
    return { query: q, matches, message: matches.length ? null : 'No facility in the DrayVision directory matches that yet. Only directory facilities can be previewed for now.' };
  });
  // Phase 11: the port directory (one terminal, fac-1), wait estimates, gate reports, trip sharing.
  let terminals: TerminalSummary[] = [terminalSummary()];
  const details: Record<string, TerminalDetail> = { 'fac-1': terminalDetail() };
  let session: TrackingSession | null = null;
  const sentPoints: TrackingPoint[] = [];
  const waitOf = (id: string): WaitEstimate => details[id]?.wait ?? noWaitData;
  const reportReply = (id: string, message: string): PortReportResult => ({ recorded: true, message, wait: waitOf(id) });
  let sharing = SHARING;
  const ports = jest.fn(async (): Promise<PortsResponse> => ({
    directory_version: 'test-ports-1',
    terminals,
    sharing,
    message: terminals.length ? null : 'No terminals in the DrayVision port directory yet — each is added once its gates and hours are verified.',
  }));
  const terminal = jest.fn(async (id: string): Promise<TerminalDetail> => {
    const d = details[id];
    if (!d) throw new ApiError(404, { error: 'NOT_FOUND', message: `Terminal ${id} is not in the DrayVision port directory` });
    return d;
  });
  const terminalWait = jest.fn(async (id: string) => waitOf(id));
  const gateEvent = jest.fn(async (id: string, input: GateEventCreate) => {
    const parsed = GateEventCreateSchema.parse(input); // same rules as the server: vehicle_state PARKED
    return reportReply(id, parsed.kind === 'ARRIVED_AT_GATE' ? 'Arrival noted. Tap “Cleared the gate” once you’re through — only the time between the two is kept.' : 'Thanks — your 42 min at the gate is now part of the estimate, without your name on it.');
  });
  const waitReport = jest.fn(async (id: string, input: WaitReportCreate) => {
    WaitReportCreateSchema.parse(input);
    return reportReply(id, 'Thanks — your wait is now part of the estimate, without your name on it.');
  });
  const waitCorrection = jest.fn(async (id: string, input: WaitCorrectionCreate) => {
    const parsed = WaitCorrectionCreateSchema.parse(input);
    return reportReply(id, parsed.kind === 'STOPPED' ? 'Thanks — the estimate now shows drivers say the gate is stopped.' : 'Thanks — the estimate now shows drivers say the gate is moving fast.');
  });
  const startTracking = jest.fn(async (input: TrackingStart): Promise<TrackingSession> => {
    const parsed = TrackingStartSchema.parse(input); // consent: true is required, as on the server
    const center = details[parsed.terminal_id]?.target.coords;
    if (!center) throw new ApiError(404, { error: 'NOT_FOUND', message: 'not a terminal' });
    session = {
      id: `trk-${sentPoints.length + 1}`,
      terminal_id: parsed.terminal_id,
      state: 'ACTIVE',
      started_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 8 * 3_600_000).toISOString(),
      zone: { center, radius_m: 2000 },
      message: 'Sharing your gate wait at Port Fixture Terminal until you stop it, arrive, or 20:00 UTC. Only positions within 1.2 mi (2 km) of the gate leave your phone, and only the wait time is kept.',
    };
    return session;
  });
  const currentTracking = jest.fn(async () => session);
  const sendTrackingPoints = jest.fn(async (_id: string, points: TrackingPoint[]) => {
    sentPoints.push(...points);
    return { accepted: points.length, discarded: 0 };
  });
  const stopTracking = jest.fn(async (_id: string) => {
    session = null;
    return { state: 'STOPPED' as const, contributed: true, message: 'Stopped. Your wait at the gate (the time only) is now part of the estimate.' };
  });

  const facilityPreview = jest.fn(async (id: string, opts: { moveId?: string | null } = {}): Promise<DestinationPreview> => {
    const p = previews[id];
    if (!p) throw new ApiError(404, { error: 'NOT_FOUND', message: `Facility ${id} not found` });
    const d = details[id];
    if (!d) return p;
    const moveId = opts.moveId ?? null;
    const target = d.move_targets.find((m) => m.move_id === moveId);
    return { ...p, target: target?.target ?? p.target, wait: d.wait, port: portMovePreview(moveId, { target_note: target?.note ?? null }, d) };
  });
  const previewImageSource = jest.fn((path: string, opts: { noStore?: boolean } = {}) => ({ uri: `http://api.test${path}`, headers: { 'x-device-id': 'dev-x' }, ...(opts.noStore ? { cache: 'reload' as const } : {}) }));
  const route = jest.fn(async (req: RouteRequest): Promise<RouteResponse> => {
    const p = profiles.find((x) => x.id === req.truck_profile_id);
    if (!p) throw new ApiError(404, { error: 'PROFILE_NOT_FOUND', message: 'not found' });
    if (!isCompleteProfile(p)) {
      const c = profileCompleteness(p);
      throw new ApiError(422, { error: 'PROFILE_INCOMPLETE', message: c.message!, missing_fields: c.missing_fields });
    }
    n += 1;
    const r = lRoute(`route-${n}`, 'PASS', p);
    return response(req.include_tolls ? { ...r, toll: estimatedToll(r.route_id) } : r);
  });

  let tile = tileConfigFixture('maptiler');
  const reports: HazardReport[] = [];
  const overlays = overlayFixtures();

  // Phase 12: sponsored listings + the stops directory, with the server's context rule (a listing
  // is only ever served in a context its category is mapped to) and labels.
  let sponsoredRecords = sponsoredRecordFixtures();
  let organicPlaces = organicFixtures();
  const serve = (r: SponsoredRecord, context: DriverContext): SponsoredListing => ({
    ...r,
    label: 'Sponsored',
    context,
    why: `Sponsored · ${ADVERTISER_CATEGORY_TEXT[r.category]} — shown because you’re ${DRIVER_CONTEXT_TEXT[context].toLowerCase()}.`,
  });
  const servable = (context: DriverContext) => sponsoredRecords.filter((r) => FAKE_CONTEXT_CATEGORIES[context].includes(r.category));
  const sponsoredPins = jest.fn(async (context: DriverContext, _bbox: [number, number, number, number]): Promise<SponsoredListing[]> => servable(context).map((r) => serve(r, context)));
  const serviceSearch = jest.fn(async (input: { kind: ServiceKind; near: LngLat; q?: string | null; context?: DriverContext | null }): Promise<DirectoryResponse> => {
    const allowed = FAKE_DIRECTORY_CONTEXTS[input.kind];
    const context = input.context ?? allowed[0]!;
    if (!allowed.includes(context)) throw new ApiError(400, { error: 'BAD_REQUEST', message: `A ${input.kind} search can’t be made in ${context}` });
    const q = (input.q ?? '').toLowerCase();
    const match = (text: string) => q.split(/\s+/).filter(Boolean).every((w) => text.toLowerCase().includes(w));
    const organic = organicPlaces.filter((o) => o.kinds.includes(input.kind) && match(`${o.name} ${o.address ?? ''}`));
    const ads = servable(context).filter((r) => r.services.includes(input.kind) && match(`${r.business_name} ${r.address}`)).slice(0, 2);
    // Like the server: an ad never goes above a safety-relevant organic result (here: after the first organic one).
    const items: DirectoryItem[] = [];
    const firstSafe = organic.findIndex((o) => o.safety_relevant);
    const anchor = Math.max(firstSafe, organic.length > 0 ? 0 : -1);
    organic.forEach((o, i) => {
      items.push(o);
      if (i === anchor) for (const a of ads) items.push({ type: 'SPONSORED', rank: 0, distance_m: 1500, listing: serve(a, context) });
    });
    if (anchor < 0) for (const a of ads) items.push({ type: 'SPONSORED', rank: 0, distance_m: 1500, listing: serve(a, context) });
    const results = items.map((it, i) => ({ ...it, rank: i + 1 }));
    return {
      kind: input.kind,
      context,
      query: input.q || null,
      results,
      organic_count: organic.length,
      sponsored_count: ads.length,
      message: organic.length === 0 ? (ads.length > 0 ? 'No places from our directory match here yet — the results shown are sponsored.' : 'Nothing found nearby yet.') : null,
      attributions: organic.length > 0 ? ['© OpenStreetMap contributors'] : [],
    };
  });
  const sponsoredListing = jest.fn(async (id: string, context: DriverContext): Promise<SponsoredListingDetail> => {
    const r = servable(context).find((x) => x.id === id);
    if (!r) throw new ApiError(404, { error: 'NOT_FOUND', message: `Sponsored listing ${id} not found` });
    return {
      listing: serve(r, context),
      disclosure: 'Paid placement. It doesn’t change your route, safety checks or wait estimates. DrayVision never tells advertisers who you are or where you’ve been — they see totals only.',
      attributes_note: '“Advertiser says” means the business told us and DrayVision hasn’t checked it yet.',
    };
  });
  const sponsoredInquiry = jest.fn(async (id: string, input: { kind: 'CALL' | 'DIRECTIONS'; context: DriverContext }) => {
    SponsoredInquiryCreateSchema.parse({ ...input, vehicle_state: 'PARKED' });
    if (!servable(input.context).some((x) => x.id === id)) throw new ApiError(404, { error: 'NOT_FOUND', message: 'not found' });
    return { recorded: true };
  });

  // Phase 10: contributions, with the server's create rules (shared schemas: vehicle_state PARKED,
  // label / pin rules). A NEW contributor's work goes to moderation; an ESTABLISHED driver's
  // entrance pin opens for confirmations.
  let contributor: ContributorStatus = {
    contributor: { account_id: 'acct-1', state: 'NEW', changed_by: null, changed_at: null, reason: null },
    contributions_enabled: true,
    photos_enabled: true,
  };
  let policy: PhotoPolicy = { allowed: true, zone: null, message: 'Photos are welcome here from public roads.' };
  let open: { contributions: PublicContribution[]; message: string | null } = { contributions: [], message: 'Nothing to confirm here right now.' };
  const contributions: Contribution[] = [];
  const contribution = (over: Partial<Contribution> & Pick<Contribution, 'kind' | 'status' | 'facility_id'>): Contribution => {
    const at = ts();
    return ContributionSchema.parse({
      id: `c-${contributions.length + 1}`,
      account_id: 'acct-1',
      captured_at: at,
      last_confirmed_at: null,
      verified_via: null,
      photo: null,
      note: null,
      condition: null,
      confirmations: 0,
      disputes: 0,
      dispute_reason: null,
      moderation: [],
      feedback: null,
      round_started_at: at,
      created_at: at,
      updated_at: at,
      ...over,
    });
  };
  const contributorStatus = jest.fn(async () => contributor);
  const photoPolicy = jest.fn(async (_facilityId: string, _at: LngLat | null): Promise<PhotoPolicy> => policy);
  const submitPhoto = jest.fn(async (input: PhotoContributionCreate): Promise<Contribution> => {
    const p = PhotoContributionCreateSchema.parse(input);
    if (!policy.allowed) throw new ApiError(403, { error: 'PHOTO_PROHIBITED_LOCATION', message: policy.message });
    const established = contributor.contributor.state === 'ESTABLISHED';
    const id = `c-${contributions.length + 1}`;
    const c = contribution({
      id,
      kind: 'PHOTO',
      status: established && p.labels.includes('TRUCK_ENTRANCE') && p.pin && !p.labels.includes('ENTRANCE_MOVED_CLOSED') ? 'OPEN_FOR_VALIDATION' : 'PENDING_MODERATION',
      facility_id: p.facility_id,
      ...(p.captured_at ? { captured_at: p.captured_at } : {}),
      photo: {
        labels: p.labels,
        pin: p.pin,
        entrance_street: p.entrance_street,
        reported_entrance_id: p.entrance_id,
        note: p.note,
        image_path: `/contributions/${id}/photo`,
        width: 1600,
        height: 1200,
        checks: { captured_at_source: p.captured_at ? 'DEVICE' : 'UPLOAD_TIME', exif_gps_present: false, exif_distance_m: null, flags: [] },
        redaction: { detector: 'fixture', faces: 0, plates: 0, processed_at: ts() },
        original: { retained: false, delete_by: null, deleted_at: null },
        entrance_id: null,
      },
    });
    contributions.unshift(c);
    return c;
  });
  const submitNote = jest.fn(async (input: NoteContributionCreate): Promise<Contribution> => {
    const n = NoteContributionCreateSchema.parse(input);
    const c = contribution({ kind: 'NOTE', status: 'PENDING_MODERATION', facility_id: n.facility_id, note: { hours_observed: n.hours_observed, check_in_procedure: n.check_in_procedure, staging_wait: n.staging_wait, free_text: n.free_text } });
    contributions.unshift(c);
    return c;
  });
  const reportCondition = jest.fn(async (facilityId: string, input: ConditionReportCreate): Promise<Contribution> => {
    const r = ConditionReportCreateSchema.parse(input);
    const c = contribution({ kind: 'CONDITION', status: 'LIVE', facility_id: facilityId, condition: { kind: r.kind, wait_minutes: r.wait_minutes, note: r.note, expires_at: '2026-11-09T12:00:00.000Z' } });
    contributions.unshift(c);
    return c;
  });
  const requireEstablished = () => {
    if (contributor.contributor.state !== 'ESTABLISHED') throw new ApiError(403, { error: 'CONTRIBUTOR_NOT_ESTABLISHED', message: 'You can confirm entrances once a moderator has approved one of your contributions.' });
  };
  const validateContribution = jest.fn(async (id: string, input: ValidationCreate): Promise<PublicContribution> => {
    const v = ValidationCreateSchema.parse(input);
    requireEstablished();
    const c = open.contributions.find((x) => x.id === id);
    if (!c) throw new ApiError(404, { error: 'NOT_FOUND', message: `Contribution ${id} not found` });
    return v.verdict === 'ENTRANCE_CORRECT' ? { ...c, confirmations: c.confirmations + 1 } : { ...c, status: 'PENDING_MODERATION' };
  });
  const validateEntrance = jest.fn(async (facilityId: string, entranceId: string, input: ValidationCreate): Promise<EntranceValidationResult> => {
    const v = ValidationCreateSchema.parse(input);
    requireEstablished();
    return {
      validation: { id: 'v-1', account_id: 'acct-1', target: { kind: 'ENTRANCE', facility_id: facilityId, entrance_id: entranceId }, verdict: v.verdict, note: v.note, created_at: ts() },
      entrance: { id: entranceId, street: 'Corbin St', under_review: v.verdict === 'ENTRANCE_WRONG' },
    };
  });
  const contributionPhotoSource = jest.fn((path: string) => ({ uri: `http://api.test${path}`, headers: { 'x-device-id': 'dev-x' } }));

  let liveFeeds: LiveFeed[] = [
    { feed_id: 'ny511', status: 'OK', last_success_at: new Date().toISOString(), last_attempt_at: new Date().toISOString() },
    { feed_id: 'nj511', status: 'OK', last_success_at: new Date().toISOString(), last_attempt_at: new Date().toISOString() },
  ];
  const api: DrayVisionApi & { setDeviceId: jest.Mock; baseUrl: string; styleUrl: string } = {
    ports,
    terminal,
    terminalWait,
    gateEvent,
    waitReport,
    waitCorrection,
    startTracking,
    currentTracking,
    sendTrackingPoints,
    stopTracking,
    contributorStatus,
    photoPolicy,
    submitPhoto,
    submitNote,
    reportCondition,
    myContributions: jest.fn(async () => [...contributions]),
    openForValidation: jest.fn(async () => open),
    validateContribution,
    validateEntrance,
    contributionPhotoSource,
    baseUrl: 'http://api.test',
    styleUrl: 'http://api.test/tiles/style.json',
    setDeviceId: jest.fn(),
    tileConfig: jest.fn(async () => tile),
    reportMapSession: jest.fn(async () => undefined),
    myMapUsage: jest.fn(
      async (): Promise<MapUsageResponse> => ({
        device_id: 'dev-x',
        days: [{ day: '2026-11-06', source: tile.source, sessions: 3, proxy_requests: 120, upstream_requests: 120, billable_requests: 96, by_kind: {}, estimated_cost_usd: 0.0144 }],
      }),
    ),
    restrictions: jest.fn(async () => overlays.restrictions),
    trafficCorridor,
    tollProvider: jest.fn(async () => ({
      provider: 'tollsmart',
      display_name: 'Tollsmart',
      shares: ['planned route (start, destination and path)', 'departure time', 'truck axles, weight, height and trailer details', 'transponders you carry'],
      privacy_url: 'https://www.tollsmart.com/privacy-policy/',
      server_cache_allowed: false,
    })),
    submitHazardReport: jest.fn(async (input: HazardReportCreate): Promise<HazardReport> => {
      const parsed = HazardReportCreateSchema.parse(input); // same rules as the server, incl. vehicle_state: PARKED
      const at = ts();
      const r: HazardReport = {
        id: `rep-${reports.length + 1}`,
        account_id: 'acct-1',
        kind: parsed.kind,
        location: parsed.location,
        hazard_id: parsed.hazard_id ?? null,
        route_id: parsed.route_id ?? null,
        maneuver_index: parsed.maneuver_index ?? null,
        observed_clearance_m: parsed.observed_clearance_m ?? null,
        observed_restriction: parsed.observed_restriction ?? null,
        note: parsed.note,
        status: 'SUBMITTED',
        created_at: at,
        updated_at: at,
        review: null,
        shipped: null,
        acknowledgement: null,
      };
      reports.unshift(r);
      return r;
    }),
    myHazardReports: jest.fn(async () => [...reports]),
    traffic: jest.fn(async () => overlays.traffic),
    // Addendum v1.3: the LIVE / NOT LIVE pill. Every feed polled just now unless a test says otherwise.
    liveFeeds: jest.fn(async () => liveFeeds),
    cameras: jest.fn(async () => []),
    cameraCorridor,
    cameraStill,
    resolveDestination,
    facilityPreview,
    previewImageSource,
    facilities: jest.fn(async () => overlays.facilities),
    sponsoredPins,
    serviceSearch,
    sponsoredListing,
    sponsoredInquiry,
    route,
    listProfiles: jest.fn(async () => [...profiles]),
    createProfile: jest.fn(async (input: TruckProfileCreate) => {
      const { is_default, ...fields } = TruckProfileCreateSchema.parse(input);
      const first = profiles.length === 0;
      if (first || is_default) profiles = profiles.map((x) => ({ ...x, is_default: false }));
      const t = ts();
      const p = TruckProfileSchema.parse({ ...fields, id: `truck-${profiles.length + 1}`, account_id: 'dev-device-account', version: 1, is_default: first || !!is_default, created_at: t, updated_at: t });
      profiles.push(p);
      return p;
    }),
    updateProfile: jest.fn(async (id: string, patch: TruckProfileUpdate) => {
      const cur = profiles.find((x) => x.id === id);
      if (!cur) throw new ApiError(404, { error: 'PROFILE_NOT_FOUND', message: 'not found' });
      if (patch.expected_version !== cur.version) throw new ApiError(409, { error: 'VERSION_CONFLICT', message: 'conflict', current_version: cur.version });
      const { expected_version: _e, ...fields } = patch;
      const next = TruckProfileSchema.parse({ ...cur, ...fields, version: cur.version + 1, updated_at: ts() });
      profiles = profiles.map((x) => (x.id === id ? next : x));
      return next;
    }),
    setDefaultProfile: jest.fn(async (id: string) => {
      profiles = profiles.map((x) => ({ ...x, is_default: x.id === id }));
      return profiles.find((x) => x.id === id)!;
    }),
    deleteProfile: jest.fn(async (id: string) => {
      profiles = profiles.filter((x) => x.id !== id);
    }),
  };
  return {
    api,
    route,
    /** Addendum v1.3: set what /health says about the live feeds. */
    setLiveFeeds: (f: LiveFeed[]) => {
      liveFeeds = f;
    },
    trafficCorridor,
    cameraCorridor,
    cameraStill,
    resolveDestination,
    facilityPreview,
    previewImageSource,
    /** Phase 10 controls. */
    contrib: {
      submitPhoto,
      submitNote,
      reportCondition,
      photoPolicy,
      validateContribution,
      validateEntrance,
      contributionPhotoSource,
      setContributor: (state: ContributorStatus['contributor']['state'], over: Partial<Omit<ContributorStatus, 'contributor'>> = {}) => {
        contributor = { ...contributor, ...over, contributor: { ...contributor.contributor, state } };
      },
      setPolicy: (p: PhotoPolicy) => {
        policy = p;
      },
      setOpen: (o: typeof open) => {
        open = o;
      },
      /** A contribution already on the server (e.g. one a moderator turned down). */
      seed: (over: Partial<Contribution> & Pick<Contribution, 'kind' | 'status' | 'facility_id'>) => {
        const c = contribution(over);
        contributions.unshift(c);
        return c;
      },
      all: () => contributions,
    },
    /** Phase 11 controls. */
    port: {
      ports,
      terminal,
      gateEvent,
      waitReport,
      waitCorrection,
      startTracking,
      currentTracking,
      sendTrackingPoints,
      stopTracking,
      sentPoints,
      setTerminals: (t: TerminalSummary[]) => {
        terminals = t;
      },
      setDetail: (d: TerminalDetail) => {
        details[d.facility_id] = d;
        terminals = terminals.map((t) => (t.facility_id === d.facility_id ? { ...t, wait: d.wait, freshness: d.freshness } : t));
      },
      session: () => session,
      /** What the server says about driver sharing (e.g. switched off until the contributor licence is in place). */
      setSharing: (terms: typeof SHARING) => {
        sharing = terms;
        for (const id of Object.keys(details)) details[id] = { ...details[id]!, sharing: terms };
      },
    },
    /** Phase 12 controls. */
    sponsored: {
      pins: sponsoredPins,
      search: serviceSearch,
      listing: sponsoredListing,
      inquiry: sponsoredInquiry,
      setRecords: (r: SponsoredRecord[]) => {
        sponsoredRecords = r;
      },
      setOrganic: (o: OrganicItem[]) => {
        organicPlaces = o;
      },
    },
    /** Phase 9: replace or add a facility preview the fake server returns. */
    setPreview: (p: DestinationPreview) => {
      previews[p.facility.id] = p;
    },
    /** Flip the server's tile-source flag (what ops would do in config). */
    setTileSource: (source: TileConfig['source']) => {
      tile = tileConfigFixture(source);
    },
    /** Simulate an edit made on another device. */
    editElsewhere: (id: string, fields: Partial<TruckProfile>) => {
      profiles = profiles.map((x) => (x.id === id ? { ...x, ...fields, version: x.version + 1, updated_at: ts() } : x));
    },
    current: () => profiles,
  };
}

export function memoryStore(seed: Record<string, string> = {}): KeyValueStore & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: async (k) => data.get(k) ?? null,
    setItem: async (k, v) => {
      data.set(k, v);
    },
  };
}

export function tileConfigFixture(source: TileConfig['source']): TileConfig {
  const maptiler = source === 'maptiler';
  return {
    config_version: `v-${source}`,
    source,
    delivery: 'proxy',
    style_url: `http://api.test/tiles/${source}/style.json`,
    layer_anchors: true,
    attribution: maptiler ? [MAPTILER_ATTRIBUTION, OSM_ATTRIBUTION] : [OSM_ATTRIBUTION],
    billing_unit: maptiler ? 'request' : 'none',
    device_cache: { ambient_cache_bytes: 268_435_456 },
    prefetch: { enabled: !maptiler, corridor_buffer_m: 500, corridor_chunk_m: 1000, destination_radius_m: 1500, min_zoom: 10, max_zoom: 16, max_tiles_per_pack: 2000, max_packs: 80 },
    export: { snapshot_allowed: !maptiler },
    session: { max_duration_s: 21_600, max_requests: 10_000 },
  };
}

const src = { kind: 'OFFICIAL' as const, name: 'fixture', dataset_version: '1', retrieved_at: '2026-11-01T00:00:00Z', rights_id: 'osm' };

/** A live traffic item as /traffic returns it (with its source timestamp and attribution). */
export function trafficItem(over: Partial<TrafficItem> = {}): TrafficItem {
  return {
    id: 'ny511:crash-1',
    type: 'INCIDENT',
    location: { lng: 0.005, lat: 0.005 },
    severity: 'MAJOR',
    blocking: true,
    severity_basis: 'SOURCE',
    description: 'Crash, all lanes closed',
    roadway: 'I-278',
    direction: 'Eastbound',
    lanes: 'All lanes',
    source: { feed_id: 'ny511', attribution: 'powered by 511NY', agency: null, source_id: 'crash-1' },
    published_at: '2026-11-06T12:57:00.000Z',
    starts_at: null,
    expires_at: null,
    ...over,
  };
}

/** The fake server's copy of the context rule (the real one is server config, never the app's). */
export const FAKE_CONTEXT_CATEGORIES: Record<DriverContext, AdvertiserCategory[]> = {
  FUEL_STOP: ['TRUCK_STOP', 'FUEL_CARD'],
  PORT_MOVE: ['CONTAINER_YARD', 'CHASSIS_PROVIDER'],
  FACILITY_VIEW: ['TRUCK_PARKING', 'REPAIR_SERVICE'],
  BREAKDOWN: ['MOBILE_MECHANIC', 'TIRE_SERVICE'],
  SERVICE_SEARCH: ['WAREHOUSE', 'TRUCK_SERVICE'],
};
const FAKE_DIRECTORY_CONTEXTS: Record<ServiceKind, DriverContext[]> = {
  FUEL: ['FUEL_STOP'],
  PARKING: ['SERVICE_SEARCH', 'FACILITY_VIEW'],
  REPAIR: ['SERVICE_SEARCH', 'BREAKDOWN', 'FACILITY_VIEW'],
  TIRE: ['SERVICE_SEARCH', 'BREAKDOWN'],
  YARD: ['PORT_MOVE'],
};

/** A listing as stored (what the server serves adds the label, the context and why). */
export type SponsoredRecord = Omit<SponsoredListing, 'label' | 'context' | 'why'>;
export type OrganicItem = Extract<DirectoryItem, { type: 'ORGANIC' }>;

const record = (id: string, category: AdvertiserCategory, services: ServiceKind[], name: string, over: Partial<SponsoredRecord> = {}): SponsoredRecord => ({
  id,
  advertiser_id: `adv-${id}`,
  facility_id: null,
  business_name: name,
  category,
  services,
  location: { lng: -74.13, lat: 40.67 },
  address: '200 Doremus Ave, Newark, NJ',
  phone: '+1 973 555 0100',
  website_url: 'https://example.com/',
  description: null,
  attributes: [{ key: 'TRUCK_PARKING_SPACES', value: 40, basis: 'ADVERTISER_DECLARED', verified_at: null, label: 'Advertiser says' }],
  ...over,
});

/** One advertiser per category the driver-facing tests exercise. */
export function sponsoredRecordFixtures(): SponsoredRecord[] {
  return [
    record('sp-yard', 'CONTAINER_YARD', ['YARD'], 'Harbor Chassis & Container Yard', {
      attributes: [
        { key: 'TRUCK_PARKING_SPACES', value: 40, basis: 'ADVERTISER_DECLARED', verified_at: null, label: 'Advertiser says' },
        { key: 'OVERNIGHT_PARKING', value: true, basis: 'VERIFIED', verified_at: '2026-11-20T00:00:00.000Z', label: 'Verified by DrayVision 2026-11-20' },
      ],
      description: 'Chassis and empties, 24/7 gate.',
    }),
    record('sp-fuel', 'TRUCK_STOP', ['FUEL', 'PARKING'], 'Doremus Truck Stop'),
    record('sp-mech', 'MOBILE_MECHANIC', ['REPAIR'], 'Roadside Mobile Mechanics', { attributes: [] }),
    record('sp-tire', 'TIRE_SERVICE', ['TIRE'], 'Port Tire Service'),
    record('sp-park', 'TRUCK_PARKING', ['PARKING'], 'Secure Truck Parking Newark'),
    record('sp-svc', 'TRUCK_SERVICE', ['REPAIR', 'TIRE'], 'Newark Truck Service Center', {
      attributes: [{ key: 'SERVICE_BAYS', value: 6, basis: 'ADVERTISER_DECLARED', verified_at: null, label: 'Advertiser says' }],
    }),
  ];
}

const organic = (id: string, kinds: ServiceKind[], name: string, distance_m: number, over: Partial<OrganicItem> = {}): OrganicItem => ({
  type: 'ORGANIC',
  rank: 1,
  id,
  name,
  kinds,
  location: { lng: -74.12, lat: 40.68 },
  distance_m,
  address: null,
  attributes: [],
  safety_relevant: false,
  source: { name: 'OpenStreetMap', attribution: '© OpenStreetMap contributors' },
  ...over,
});

/** Organic directory places (what our OSM-derived directory would hold). */
export function organicFixtures(): OrganicItem[] {
  return [
    organic('osm-fuel-1', ['FUEL'], 'Doremus Diesel Plaza', 1000, { attributes: [{ key: 'DIESEL', value: true, basis: 'SOURCE', verified_at: null, label: 'From OpenStreetMap' }] }),
    organic('osm-park-1', ['PARKING'], 'Port Newark Truck Lot', 2000, { safety_relevant: true }),
    organic('osm-repair-1', ['REPAIR'], 'Corbin Truck Repair', 2000),
    organic('osm-tire-1', ['TIRE', 'REPAIR'], 'Turnpike Tire & Truck', 3000),
    organic('osm-yard-1', ['YARD'], 'Ocean Yard', 1500),
  ];
}

export function overlayFixtures(): { restrictions: Hazard[]; traffic: TrafficItem[]; facilities: Facility[]; sponsored: SponsoredListing[] } {
  return {
    restrictions: [
      {
        id: 'bridge-9',
        type: 'LOW_CLEARANCE',
        location: { lng: -74.1, lat: 40.7 },
        applies: 'UNDER',
        value: 3.9,
        restriction: null,
        hazmat_classes: [],
        description: 'low bridge',
        structure: null,
        provenance: {
          source_id: 'fhwa-nbi-nj',
          source_name: 'FHWA National Bridge Inventory (NJDOT submission)',
          source_kind: 'STATE_DOT',
          source_date: '2024-06-01',
          dataset_version: 'NBI 2025',
          source_record_id: '9',
          retrieved_at: '2026-11-30T00:00:00Z',
          url: 'https://www.fhwa.dot.gov/bridge/nbi/2025/delimited/NJ25.txt',
          rights_id: 'fhwa-nbi',
        },
        confidence: 'HIGH',
        retired: false,
      },
    ],
    traffic: [trafficItem({ id: 'ny511:t1', location: { lng: -74.12, lat: 40.69 } })],
    facilities: [
      {
        id: 'fac-1',
        name: 'Port Fixture Terminal',
        kind: 'PORT_TERMINAL',
        street_address: '1 Fixture Way',
        truck_entrances: [
          { id: 'g1', coords: { lng: -74.15, lat: 40.68 }, street: 'Corbin St', is_primary: true, verified_by: 'ops', verified_at: '2026-01-01T00:00:00.000Z', source: 'OFFICIAL', notes: null, last_confirmed_at: null, review: null, contribution_id: null, decayed_at: null },
        ],
        address_location: null,
        receiving_office: null,
        staging_area: null,
        parking: null,
        docks: [],
        notes: [],
        verification_state: 'VERIFIED',
        requires_twic: true,
      },
    ],
    sponsored: [
      {
        ...sponsoredRecordFixtures()[0]!,
        label: 'Sponsored',
        context: 'PORT_MOVE',
        why: 'Sponsored · Container yard — shown because you’re planning a port move.',
      },
    ],
  };
}
