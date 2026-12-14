import {
  CurrentTrackingSchema,
  PortReportResultSchema,
  PortsResponseSchema,
  TerminalDetailSchema,
  TrackingPointsAckSchema,
  TrackingSessionSchema,
  TrackingStopResultSchema,
  WaitEstimateSchema,
  type GateEventCreate,
  type PortReportResult,
  type PortsResponse,
  type TerminalDetail,
  type TrackingPoint,
  type TrackingPointsAck,
  type TrackingSession,
  type TrackingStart,
  type TrackingStopResult,
  type WaitCorrectionCreate,
  type WaitEstimate,
  type WaitReportCreate,
  ContributionListSchema,
  ContributionSchema,
  ContributorStatusSchema,
  EntranceValidationResultSchema,
  PhotoPolicySchema,
  PublicContributionListSchema,
  PublicContributionSchema,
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
  CameraCorridorResponseSchema,
  CameraStillSchema,
  CamerasResponseSchema,
  DestinationPreviewSchema,
  DestinationResolveResponseSchema,
  FacilitiesResponseSchema,
  HazardReportListSchema,
  HazardReportSchema,
  MapUsageResponseSchema,
  RestrictionsResponseSchema,
  DirectoryResponseSchema,
  SponsoredInquiryResultSchema,
  SponsoredListingDetailSchema,
  SponsoredPinsResponseSchema,
  type DirectoryResponse,
  type DriverContext,
  type InquiryKind,
  type ServiceKind,
  type SponsoredInquiryResult,
  type SponsoredListingDetail,
  TileConfigSchema,
  TollProviderInfoSchema,
  TrafficResponseSchema,
  TrafficCorridorResponseSchema,
  ApiErrorSchema,
  HealthResponseSchema,
  ProfilesResponseSchema,
  RouteResponseSchema,
  TruckProfileSchema,
  type ApiError as ApiErrorBody,
  type Camera,
  type CameraCorridorResponse,
  type CameraStill,
  type DestinationPreview,
  type DestinationResolveResponse,
  type Facility,
  type Hazard,
  type HazardReport,
  type HazardReportCreate,
  type HealthResponse,
  type MapSessionStart,
  type MapUsageResponse,
  type SponsoredListing,
  type TileConfig,
  type TollProviderInfo,
  type TrafficItem,
  type TrafficCorridorResponse,
  type Route,
  type RouteRequest,
  type RouteResponse,
  type TruckProfile,
  type TruckProfileCreate,
  type TruckProfileUpdate,
} from '@drayvision/shared';
import type { z } from 'zod';
import { apiBaseUrl, config } from '../config';

/**
 * The ONLY network client in the app. It talks to the DrayVision API, which holds every
 * metered key, caches, and meters. Do not add direct calls to tile/toll/traffic/imagery vendors.
 * Every response is validated against the shared schemas — a drifted server fails loudly here.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody,
  ) {
    super(body.message);
  }
  get code(): ApiErrorBody['error'] {
    return this.body.error;
  }
}

/** The routing calls the navigation layer needs — an interface so tests can fake it. */
export interface RoutingApi {
  route(req: RouteRequest): Promise<RouteResponse>;
  /** Live traffic along a route ahead of `fromAlongM` (our API's cached feeds — never a 511 source). */
  /** `hazmatCarrying`: the trip's truck (Phase 14: lets a HAZMAT pull-back reach a trip in progress). */
  trafficCorridor(geometry: Route['geometry'], fromAlongM: number, hazmatCarrying?: boolean): Promise<TrafficCorridorResponse>;
}

/** Profile calls — server is the source of truth; the device caches. */
export interface ProfilesApi {
  listProfiles(): Promise<TruckProfile[]>;
  createProfile(input: TruckProfileCreate): Promise<TruckProfile>;
  updateProfile(id: string, patch: TruckProfileUpdate): Promise<TruckProfile>;
  setDefaultProfile(id: string): Promise<TruckProfile>;
  deleteProfile(id: string): Promise<void>;
}

/** Map calls: tile config, overlay layers, usage analytics. */
export type BBox = readonly [west: number, south: number, east: number, north: number];
export interface MapApi {
  tileConfig(): Promise<TileConfig>;
  reportMapSession(s: MapSessionStart): Promise<void>;
  myMapUsage(day?: string): Promise<MapUsageResponse>;
  restrictions(bbox: BBox): Promise<Hazard[]>;
  traffic(bbox: BBox): Promise<TrafficItem[]>;
  cameras(bbox: BBox): Promise<Camera[]>;
  facilities(bbox: BBox): Promise<Facility[]>;
  /**
   * Sponsored pins for the PLANNING map (Phase 12), in a driver context — only listings whose
   * category that context allows come back, each labelled "Sponsored".
   */
  sponsoredPins(context: DriverContext, bbox: BBox): Promise<SponsoredListing[]>;
  /**
   * Addendum v1.3: each live traffic feed's last successful poll (from /health), for the LIVE /
   * NOT LIVE pill. Stale or down feeds keep the "not live" label (the sample-data rule).
   */
  liveFeeds(): Promise<LiveFeed[]>;
}

/** One live feed's state, as /health reports it. */
export type LiveFeed = HealthResponse['feeds'][number];

/**
 * Traffic cameras (Phase 8). Only cameras in the server's rights registry exist. Images come ONLY
 * from our API's still endpoint, which the server refreshes at each source's interval; the app
 * never calls a camera source.
 */
export interface CamerasApi {
  /** Cameras along a route ahead of `fromAlongM`, nearest-first. */
  cameraCorridor(geometry: Route['geometry'], fromAlongM: number): Promise<CameraCorridorResponse>;
  /** An AUTHORIZED_EMBED camera's current image together with its timestamp. */
  cameraStill(id: string): Promise<CameraStill>;
}

/** Driver hazard reports (Phase 5): input to a review queue, never live validation. */
export interface ReportsApi {
  submitHazardReport(input: HazardReportCreate): Promise<HazardReport>;
  myHazardReports(): Promise<HazardReport[]>;
}

/** Who computes toll estimates and what they're sent (for the opt-in disclosure). */
export interface TollsApi {
  tollProvider(): Promise<TollProviderInfo>;
}

/**
 * Destination preview (Phase 9): our facility directory, the preview, and its images — every
 * image through our API (`/imagery/street/...`), never from an imagery vendor.
 */
export interface PreviewApi {
  resolveDestination(q: string): Promise<DestinationResolveResponse>;
  /** `moveId` (Phase 11): Know Before You Go for one move at a port terminal — targets the move's verified gate. */
  facilityPreview(facilityId: string, opts?: { moveId?: string | null }): Promise<DestinationPreview>;
  /** Image source for a preview image path from our API. `noStore`: never cache (Google content). */
  previewImageSource(imagePath: string, opts?: { noStore?: boolean }): { uri: string; headers: Record<string, string>; cache?: 'reload' };
}

/**
 * Driver contributions (Phase 10): photos, notes, condition reports and confirmations — sent
 * from a PARKED truck only. Photos go to our API, which blurs faces and plates and strips all
 * metadata before anyone else can see them; contribution photos come back only through our API.
 */
export interface ContributionsApi {
  contributorStatus(): Promise<ContributorStatus>;
  /** May a photo be taken here? Asked BEFORE the camera opens (no-photo zones). */
  photoPolicy(facilityId: string, at: LngLat | null): Promise<PhotoPolicy>;
  submitPhoto(input: PhotoContributionCreate): Promise<Contribution>;
  submitNote(input: NoteContributionCreate): Promise<Contribution>;
  reportCondition(facilityId: string, input: ConditionReportCreate): Promise<Contribution>;
  myContributions(): Promise<Contribution[]>;
  openForValidation(facilityId: string): Promise<{ contributions: PublicContribution[]; message: string | null }>;
  validateContribution(id: string, input: ValidationCreate): Promise<PublicContribution>;
  validateEntrance(facilityId: string, entranceId: string, input: ValidationCreate): Promise<EntranceValidationResult>;
  /** Image source for a contribution photo path from our API (status-checked server-side). */
  contributionPhotoSource(imagePath: string): { uri: string; headers: Record<string, string> };
}

/**
 * NY/NJ port intelligence (Phase 11): the terminal directory, wait estimates (always with their
 * confidence and basis), gate reports from a PARKED truck, and opt-in trip sharing. Positions are
 * sent only inside the active session's zone, only after the driver's explicit opt-in.
 */
export interface PortsApi {
  ports(): Promise<PortsResponse>;
  terminal(terminalId: string): Promise<TerminalDetail>;
  terminalWait(terminalId: string): Promise<WaitEstimate>;
  gateEvent(terminalId: string, input: GateEventCreate): Promise<PortReportResult>;
  waitReport(terminalId: string, input: WaitReportCreate): Promise<PortReportResult>;
  waitCorrection(terminalId: string, input: WaitCorrectionCreate): Promise<PortReportResult>;
  /** Opt in for THIS trip: `consent: true` is the driver's explicit choice and travels with the request. */
  startTracking(input: TrackingStart): Promise<TrackingSession>;
  currentTracking(): Promise<TrackingSession | null>;
  sendTrackingPoints(sessionId: string, points: TrackingPoint[]): Promise<TrackingPointsAck>;
  stopTracking(sessionId: string): Promise<TrackingStopResult>;
}

/**
 * The service directory and sponsored listings (Phase 12). Sponsored results come back labelled
 * and in context; the app shows them on parked / planning surfaces only. A tap on Call or
 * Directions is counted for the advertiser as a total — never who or where.
 */
export interface SponsoredApi {
  serviceSearch(q: { kind: ServiceKind; near: LngLat; q?: string | null; context?: DriverContext | null }): Promise<DirectoryResponse>;
  sponsoredListing(id: string, context: DriverContext): Promise<SponsoredListingDetail>;
  /** Sent only from a parked truck (the server refuses anything else). */
  sponsoredInquiry(id: string, input: { kind: InquiryKind; context: DriverContext }): Promise<SponsoredInquiryResult>;
}

export type DrayVisionApi = RoutingApi & ProfilesApi & MapApi & ReportsApi & TollsApi & CamerasApi & PreviewApi & ContributionsApi & PortsApi & SponsoredApi;

export class ApiClient implements DrayVisionApi {
  constructor(
    readonly baseUrl: string = apiBaseUrl(),
    private deviceId: string = 'unregistered',
    private readonly accountId: string | null = config.account.devAccountId,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  /** Fallback style URL (active source) until /tiles/config has been fetched. */
  get styleUrl(): string {
    return `${this.baseUrl}/tiles/style.json`;
  }

  /** Stable per-install id, set once loaded from device storage; sent on every request. */
  setDeviceId(id: string): void {
    this.deviceId = id;
  }

  get device(): string {
    return this.deviceId;
  }

  private identityHeaders(): Record<string, string> {
    return { 'x-device-id': this.deviceId, ...(this.accountId ? { 'x-account-id': this.accountId } : {}) };
  }

  private async request<S extends z.ZodTypeAny | null>(
    schema: S,
    path: string,
    init: RequestInit = {},
    timeoutMs: number = config.api.timeoutMs,
  ): Promise<S extends z.ZodTypeAny ? z.output<S> : void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          ...this.identityHeaders(),
          ...(init.headers ?? {}),
        },
      });
      if (!res.ok) {
        const parsed = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        throw new ApiError(res.status, parsed.success ? parsed.data : { error: 'INTERNAL', message: `API ${path} → ${res.status}` });
      }
      if (schema === null || res.status === 204) return undefined as never;
      return (schema as z.ZodTypeAny).parse(await res.json()) as never;
    } finally {
      clearTimeout(timer);
    }
  }

  health(): Promise<HealthResponse> {
    return this.request(HealthResponseSchema, '/health');
  }

  async liveFeeds(): Promise<LiveFeed[]> {
    return (await this.health()).feeds;
  }

  route(req: RouteRequest): Promise<RouteResponse> {
    return this.request(RouteResponseSchema, '/route', { method: 'POST', body: JSON.stringify(req) });
  }

  async listProfiles(): Promise<TruckProfile[]> {
    return (await this.request(ProfilesResponseSchema, '/profiles')).profiles;
  }

  createProfile(input: TruckProfileCreate): Promise<TruckProfile> {
    return this.request(TruckProfileSchema, '/profiles', { method: 'POST', body: JSON.stringify(input) });
  }

  updateProfile(id: string, patch: TruckProfileUpdate): Promise<TruckProfile> {
    return this.request(TruckProfileSchema, `/profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }

  setDefaultProfile(id: string): Promise<TruckProfile> {
    return this.request(TruckProfileSchema, `/profiles/${encodeURIComponent(id)}/default`, { method: 'POST' });
  }

  async deleteProfile(id: string): Promise<void> {
    await this.request(null, `/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  // ---- map --------------------------------------------------------------------------------
  tileConfig(): Promise<TileConfig> {
    return this.request(TileConfigSchema, '/tiles/config');
  }

  async reportMapSession(s: MapSessionStart): Promise<void> {
    await this.request(null, '/analytics/map-sessions', { method: 'POST', body: JSON.stringify(s) });
  }

  myMapUsage(day?: string): Promise<MapUsageResponse> {
    return this.request(MapUsageResponseSchema, `/usage/maps/me${day ? `?day=${day}` : ''}`);
  }

  private bbox = (b: BBox): string => `bbox=${b.map((n) => n.toFixed(5)).join(',')}`;

  tollProvider(): Promise<TollProviderInfo> {
    return this.request(TollProviderInfoSchema, '/tolls/provider');
  }

  submitHazardReport(input: HazardReportCreate): Promise<HazardReport> {
    return this.request(HazardReportSchema, '/hazard-reports', { method: 'POST', body: JSON.stringify(input) });
  }

  async myHazardReports(): Promise<HazardReport[]> {
    return (await this.request(HazardReportListSchema, '/hazard-reports/mine')).reports;
  }

  async restrictions(b: BBox): Promise<Hazard[]> {
    return (await this.request(RestrictionsResponseSchema, `/restrictions?${this.bbox(b)}`)).restrictions;
  }

  async traffic(b: BBox): Promise<TrafficItem[]> {
    return (await this.request(TrafficResponseSchema, `/traffic?${this.bbox(b)}`)).items;
  }

  trafficCorridor(geometry: Route['geometry'], fromAlongM: number, hazmatCarrying?: boolean): Promise<TrafficCorridorResponse> {
    return this.request(TrafficCorridorResponseSchema, '/traffic/corridor', { method: 'POST', body: JSON.stringify({ geometry, from_along_m: fromAlongM, hazmat_carrying: hazmatCarrying }) });
  }

  async cameras(b: BBox): Promise<Camera[]> {
    return (await this.request(CamerasResponseSchema, `/cameras?${this.bbox(b)}`)).cameras;
  }

  cameraCorridor(geometry: Route['geometry'], fromAlongM: number): Promise<CameraCorridorResponse> {
    return this.request(CameraCorridorResponseSchema, '/cameras/corridor', { method: 'POST', body: JSON.stringify({ geometry, from_along_m: fromAlongM }) });
  }

  /** Validated on arrival: a still without its timestamp fails here and is never shown. */
  cameraStill(id: string): Promise<CameraStill> {
    return this.request(CameraStillSchema, `/cameras/${encodeURIComponent(id)}/still`);
  }

  async facilities(b: BBox): Promise<Facility[]> {
    return (await this.request(FacilitiesResponseSchema, `/facilities?${this.bbox(b)}`)).facilities;
  }

  resolveDestination(q: string): Promise<DestinationResolveResponse> {
    return this.request(DestinationResolveResponseSchema, `/destinations/resolve?q=${encodeURIComponent(q)}`);
  }

  facilityPreview(facilityId: string, opts: { moveId?: string | null } = {}): Promise<DestinationPreview> {
    const move = opts.moveId ? `?move=${encodeURIComponent(opts.moveId)}` : '';
    return this.request(DestinationPreviewSchema, `/facilities/${encodeURIComponent(facilityId)}/preview${move}`);
  }

  previewImageSource(imagePath: string, opts: { noStore?: boolean } = {}): { uri: string; headers: Record<string, string>; cache?: 'reload' } {
    if (!imagePath.startsWith('/imagery/street/')) throw new Error('preview images come only from our API');
    return { uri: `${this.baseUrl}${imagePath}`, headers: this.identityHeaders(), ...(opts.noStore ? { cache: 'reload' as const } : {}) };
  }

  // ---- contributions (Phase 10) ------------------------------------------------------------
  contributorStatus(): Promise<ContributorStatus> {
    return this.request(ContributorStatusSchema, '/contributor/me');
  }

  photoPolicy(facilityId: string, at: LngLat | null): Promise<PhotoPolicy> {
    const where = at ? `&lng=${at.lng.toFixed(6)}&lat=${at.lat.toFixed(6)}` : '';
    return this.request(PhotoPolicySchema, `/contributions/photo-policy?facility_id=${encodeURIComponent(facilityId)}${where}`);
  }

  /** A photo is a large body and the server blurs it before replying: allow longer than other calls. */
  submitPhoto(input: PhotoContributionCreate): Promise<Contribution> {
    return this.request(ContributionSchema, '/contributions/photos', { method: 'POST', body: JSON.stringify(input) }, config.api.timeoutMs * 4);
  }

  submitNote(input: NoteContributionCreate): Promise<Contribution> {
    return this.request(ContributionSchema, '/contributions/notes', { method: 'POST', body: JSON.stringify(input) });
  }

  reportCondition(facilityId: string, input: ConditionReportCreate): Promise<Contribution> {
    return this.request(ContributionSchema, `/facilities/${encodeURIComponent(facilityId)}/conditions`, { method: 'POST', body: JSON.stringify(input) });
  }

  async myContributions(): Promise<Contribution[]> {
    return (await this.request(ContributionListSchema, '/contributions/mine')).contributions;
  }

  openForValidation(facilityId: string): Promise<{ contributions: PublicContribution[]; message: string | null }> {
    return this.request(PublicContributionListSchema, `/facilities/${encodeURIComponent(facilityId)}/contributions/open`);
  }

  validateContribution(id: string, input: ValidationCreate): Promise<PublicContribution> {
    return this.request(PublicContributionSchema, `/contributions/${encodeURIComponent(id)}/validations`, { method: 'POST', body: JSON.stringify(input) });
  }

  validateEntrance(facilityId: string, entranceId: string, input: ValidationCreate): Promise<EntranceValidationResult> {
    return this.request(EntranceValidationResultSchema, `/facilities/${encodeURIComponent(facilityId)}/entrances/${encodeURIComponent(entranceId)}/validations`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  contributionPhotoSource(imagePath: string): { uri: string; headers: Record<string, string> } {
    if (!/^\/contributions\/[A-Za-z0-9_.-]+\/photo$/.test(imagePath)) throw new Error('contribution photos come only from our API');
    return { uri: `${this.baseUrl}${imagePath}`, headers: this.identityHeaders() };
  }

  // ---- ports (Phase 11) ---------------------------------------------------------------------
  ports(): Promise<PortsResponse> {
    return this.request(PortsResponseSchema, '/ports');
  }

  terminal(terminalId: string): Promise<TerminalDetail> {
    return this.request(TerminalDetailSchema, `/ports/terminals/${encodeURIComponent(terminalId)}`);
  }

  terminalWait(terminalId: string): Promise<WaitEstimate> {
    return this.request(WaitEstimateSchema, `/ports/terminals/${encodeURIComponent(terminalId)}/wait`);
  }

  gateEvent(terminalId: string, input: GateEventCreate): Promise<PortReportResult> {
    return this.request(PortReportResultSchema, `/ports/terminals/${encodeURIComponent(terminalId)}/gate-events`, { method: 'POST', body: JSON.stringify(input) });
  }

  waitReport(terminalId: string, input: WaitReportCreate): Promise<PortReportResult> {
    return this.request(PortReportResultSchema, `/ports/terminals/${encodeURIComponent(terminalId)}/wait-reports`, { method: 'POST', body: JSON.stringify(input) });
  }

  waitCorrection(terminalId: string, input: WaitCorrectionCreate): Promise<PortReportResult> {
    return this.request(PortReportResultSchema, `/ports/terminals/${encodeURIComponent(terminalId)}/wait-corrections`, { method: 'POST', body: JSON.stringify(input) });
  }

  startTracking(input: TrackingStart): Promise<TrackingSession> {
    return this.request(TrackingSessionSchema, '/port-tracking/sessions', { method: 'POST', body: JSON.stringify(input) });
  }

  async currentTracking(): Promise<TrackingSession | null> {
    return (await this.request(CurrentTrackingSchema, '/port-tracking/sessions/current')).session;
  }

  sendTrackingPoints(sessionId: string, points: TrackingPoint[]): Promise<TrackingPointsAck> {
    return this.request(TrackingPointsAckSchema, `/port-tracking/sessions/${encodeURIComponent(sessionId)}/points`, { method: 'POST', body: JSON.stringify({ points }) });
  }

  stopTracking(sessionId: string): Promise<TrackingStopResult> {
    return this.request(TrackingStopResultSchema, `/port-tracking/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST', body: '{}' });
  }

  async sponsoredPins(context: DriverContext, b: BBox): Promise<SponsoredListing[]> {
    return (await this.request(SponsoredPinsResponseSchema, `/sponsored?context=${context}&${this.bbox(b)}`)).listings;
  }

  serviceSearch(q: { kind: ServiceKind; near: LngLat; q?: string | null; context?: DriverContext | null }): Promise<DirectoryResponse> {
    const qs = new URLSearchParams({ kind: q.kind, near: `${q.near.lng},${q.near.lat}` });
    if (q.q) qs.set('q', q.q);
    if (q.context) qs.set('context', q.context);
    return this.request(DirectoryResponseSchema, `/services/search?${qs.toString()}`);
  }

  sponsoredListing(id: string, context: DriverContext): Promise<SponsoredListingDetail> {
    return this.request(SponsoredListingDetailSchema, `/sponsored/listings/${encodeURIComponent(id)}?context=${context}`);
  }

  sponsoredInquiry(id: string, input: { kind: InquiryKind; context: DriverContext }): Promise<SponsoredInquiryResult> {
    return this.request(SponsoredInquiryResultSchema, `/sponsored/listings/${encodeURIComponent(id)}/inquiries`, {
      method: 'POST',
      body: JSON.stringify({ ...input, vehicle_state: 'PARKED' }),
    });
  }
}

export const api = new ApiClient();
