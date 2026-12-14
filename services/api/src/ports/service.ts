import { randomUUID } from 'node:crypto';
import {
  haversineM,
  isVerifiedEntrance,
  navigationTarget,
  PORT_AREA_TEXT,
  PortAreaSchema,
  type Facility,
  type Freshness,
  type NavigationTarget,
  type PortMaintenanceReport,
  type PortMovePreview,
  type PortReportResult,
  type PortSharingTerms,
  type PortsResponse,
  type TerminalDetail,
  type TerminalMove,
  type TerminalRecord,
  type TerminalSummary,
  type TrackingPointsAck,
  type TrackingSession,
  type TrackingStopResult,
  type WaitCorrectionKind,
  type WaitEstimate,
  type WaitTimeObservation,
  zoneDistanceText,
} from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';
import type { Cache } from '../cache/cache.js';
import { DRIVER_CONTRIBUTIONS_RIGHTS_ID } from '../contributions/service.js';
import type { Repository } from '../db/repo.js';
import { BadRequestError, HttpError, NotFoundError } from '../errors.js';
import type { CameraService } from '../providers/cameras/service.js';
import { decideUse } from '../rights/registry.js';
import type { TerminalDirectory } from './directory.js';
import { gateDwell, roundTime, type TracePoint } from './dwell.js';
import { estimateWait } from './estimate.js';
import type { TerminalStatusProvider } from './status.js';
import type { PortStore, TrackingSessionRow } from './store.js';

export interface PortDeps {
  config: AppConfig;
  repo: Repository;
  store: PortStore;
  directory: TerminalDirectory;
  cameras: Pick<CameraService, 'near'>;
  status: TerminalStatusProvider;
  /** Short-lived anti-abuse state (per-day report slots, "already counted" markers) — never in the database. */
  cache: Cache;
  now: () => Date;
}

/** One trip near one gate never needs more points than this (8 h at one point every 6 s). */
export const MAX_POINTS_PER_SESSION = 5_000;

const DAY_MS = 86_400_000;
const AREA_ORDER = new Map(PortAreaSchema.options.map((a, i) => [a, i]));
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/**
 * NY/NJ port intelligence (Phase 11): the terminal directory, move targets, wait estimates and the
 * three ways drivers feed them — opt-in GPS for one trip, gate taps / wait reports, corrections.
 *
 * Privacy, enforced here and in the store:
 *  - collection needs the driver-contributions rights entry (pilot / prod: 451 until the
 *    contributor licence is in our terms) — and GPS needs the driver's explicit opt-in per trip;
 *  - what's kept for estimates is anonymous (facility, rounded time, minutes, source);
 *  - raw points / sessions / arrivals are purged after `tracking.rawRetentionDays`;
 *  - no method returns a trace or another driver's session.
 */
export class PortService {
  constructor(private readonly d: PortDeps) {}

  private get cfg(): AppConfig['ports'] {
    return this.d.config.ports;
  }
  get directory(): TerminalDirectory {
    return this.d.directory;
  }
  get store(): PortStore {
    return this.d.store;
  }
  get status(): TerminalStatusProvider {
    return this.d.status;
  }

  /** The same rights entry as Phase 10 contributions: wait reports and GPS observations are driver data. */
  rights(): { allowed: boolean; reason: string } {
    const r = decideUse(DRIVER_CONTRIBUTIONS_RIGHTS_ID, 0, this.d.config.rights.allowUnverified);
    return { allowed: r.allowed, reason: r.reason };
  }

  /** The terms the app shows before a driver shares anything (from config, so they can't drift). */
  sharingTerms(): PortSharingTerms {
    const allowed = this.rights().allowed;
    return {
      enabled: allowed,
      zone_radius_m: this.cfg.tracking.zoneRadiusM,
      max_session_hours: this.cfg.tracking.maxSessionHours,
      raw_retention_days: this.cfg.tracking.rawRetentionDays,
      message: allowed ? null : 'Driver wait reports and trip sharing are switched off for now.',
    };
  }

  private requireRights(): void {
    if (!this.rights().allowed) {
      throw new HttpError(451, 'RIGHTS_DENIED', 'Driver wait reports and trip sharing are switched off until the contributor licence is in DrayVision’s terms of service.');
    }
  }

  // ---- directory ----------------------------------------------------------------------------

  private async terminalFacility(id: string): Promise<{ record: TerminalRecord; facility: Facility }> {
    const record = this.d.directory.get(id);
    if (!record) throw new NotFoundError(`Terminal ${id} is not in the DrayVision port directory`);
    const facility = await this.d.repo.facility(id);
    if (!facility) throw new NotFoundError(`Terminal ${id} has no facility record`);
    return { record, facility };
  }

  /** Current or stale — a stale record is labelled, never shown as current. */
  freshness(r: TerminalRecord): Freshness {
    const ageDays = Math.floor((this.d.now().getTime() - Date.parse(r.provenance.last_verified_at)) / DAY_MS);
    const day = r.provenance.last_verified_at.slice(0, 10);
    const stale = ageDays > this.cfg.staleAfterDays;
    return {
      state: stale ? 'STALE' : 'CURRENT',
      last_verified_at: r.provenance.last_verified_at,
      source: r.provenance.source,
      source_url: r.provenance.source_url,
      message: stale
        ? `Terminal info last verified ${day} (${ageDays} days ago) — it may be out of date. Check the terminal’s own notices before you go.`
        : `Terminal info verified ${day} from ${r.provenance.source}.`,
    };
  }

  /**
   * Where navigation goes for a move: the move's own gate (e.g. a separate empty-return gate) when
   * it is verified; otherwise the terminal's navigation target, with a note saying why.
   */
  moveTarget(facility: Facility, move: TerminalMove | null): { target: NavigationTarget; note: string | null } {
    const main = navigationTarget(facility);
    if (!move?.entrance_id) return { target: main, note: null };
    const e = facility.truck_entrances.find((x) => x.id === move.entrance_id);
    if (e && isVerifiedEntrance(e)) {
      return {
        target: { kind: 'VERIFIED_ENTRANCE', coords: e.coords, entrance_id: e.id, street: e.street, message: `Navigation targets the verified ${lower(move.label)} gate on ${e.street}, not the street address.` },
        note: null,
      };
    }
    const why = !e ? 'isn’t in our directory yet' : e.review ? 'is under review after a driver report' : 'isn’t verified yet';
    const instead = main.kind === 'VERIFIED_ENTRANCE' ? `navigation targets the terminal’s verified truck entrance on ${main.street}` : lower(main.message);
    return { target: main, note: `The ${lower(move.label)} gate ${why}, so ${instead}. Follow the terminal’s signs from there.` };
  }

  private summary(r: TerminalRecord, f: Facility, wait: WaitEstimate): TerminalSummary {
    return {
      facility_id: r.facility_id,
      name: f.name,
      port_area: r.port_area,
      operator: r.operator,
      street_address: f.street_address,
      target: navigationTarget(f),
      moves: r.moves,
      freshness: this.freshness(r),
      wait,
    };
  }

  async terminals(): Promise<PortsResponse> {
    const facilities = new Map((await this.d.repo.facilities(null)).map((f) => [f.id, f]));
    const present = this.d.directory.records.filter((r) => facilities.has(r.facility_id));
    const waits = await this.estimates(present.map((r) => r.facility_id));
    const terminals = present
      .map((r) => this.summary(r, facilities.get(r.facility_id)!, waits.get(r.facility_id)!))
      .sort((a, b) => AREA_ORDER.get(a.port_area)! - AREA_ORDER.get(b.port_area)! || a.name.localeCompare(b.name));
    return {
      directory_version: this.d.directory.version,
      terminals,
      sharing: this.sharingTerms(),
      message: terminals.length > 0 ? null : 'No terminals in the DrayVision port directory yet — each is added once its gates and hours are verified.',
    };
  }

  async terminal(id: string, baseUrl: string): Promise<TerminalDetail> {
    const { record, facility } = await this.terminalFacility(id);
    const s = this.summary(record, facility, await this.wait(id));
    return {
      ...s,
      gate_hours: record.gate_hours,
      gate_info: record.gate_info,
      status_link: record.status_link,
      // Phase 8 cameras near the terminal: registry-checked (DO_NOT_USE never appears; LINK_ONLY is a link).
      cameras: s.target.coords ? await this.d.cameras.near(s.target.coords, this.cfg.cameraRadiusM, baseUrl) : [],
      move_targets: record.moves.map((m) => ({ move_id: m.id, ...this.moveTarget(facility, m) })),
      sharing: this.sharingTerms(),
    };
  }

  /**
   * Know Before You Go for a terminal (and optionally one move): the terminal as published, the
   * move, the move's navigation target and the wait estimate. Null for a facility that isn't a
   * terminal in the directory.
   */
  async movePreview(facility: Facility, moveId: string | null): Promise<{ port: PortMovePreview; target: NavigationTarget; wait: WaitEstimate } | null> {
    const record = this.d.directory.get(facility.id);
    if (!record) {
      if (moveId) throw new BadRequestError(`${facility.name} is not a terminal in the port directory, so it has no moves`);
      return null;
    }
    const move = moveId === null ? null : record.moves.find((m) => m.id === moveId);
    if (move === undefined) throw new BadRequestError(`${facility.name} has no move "${moveId}"`);
    const { target, note } = this.moveTarget(facility, move);
    return {
      port: {
        terminal: {
          facility_id: record.facility_id,
          name: facility.name,
          port_area: record.port_area,
          operator: record.operator,
          street_address: facility.street_address,
          moves: record.moves,
          freshness: this.freshness(record),
          gate_hours: record.gate_hours,
          gate_info: record.gate_info,
          status_link: record.status_link,
        },
        sharing: this.sharingTerms(),
        move,
        target_note: note,
      },
      target,
      wait: await this.wait(facility.id),
    };
  }

  // ---- wait estimates -----------------------------------------------------------------------

  async wait(facilityId: string): Promise<WaitEstimate> {
    return (await this.estimates([facilityId])).get(facilityId)!;
  }

  private async estimates(ids: string[]): Promise<Map<string, WaitEstimate>> {
    const now = this.d.now();
    const w = this.cfg.waits;
    const since = new Date(now.getTime() - Math.max(w.staleWindowMinutes, w.correctionWindowMinutes) * 60_000);
    // Driver data is shown only where its rights allow (the same gate as collecting it).
    const driverData = this.rights().allowed;
    const [observations, corrections] = driverData && ids.length > 0 ? await Promise.all([this.d.store.observations(ids, since), this.d.store.corrections(ids, since)]) : [[], []];
    const out = new Map<string, WaitEstimate>();
    for (const id of ids) {
      out.set(
        id,
        estimateWait({
          facilityId: id,
          observations: observations.filter((o) => o.facility_id === id),
          corrections: corrections.filter((c) => c.facility_id === id),
          terminalStatus: await this.d.status.status(id),
          now,
          cfg: w,
        }),
      );
    }
    return out;
  }

  // ---- driver reports (parked; anonymous once stored) ---------------------------------------

  /** Per account per UTC day, as N slots in the shared cache (nothing about the account is stored in the database). */
  private async takeDailySlot(kind: string, accountId: string, max: number, what: string): Promise<void> {
    const day = dayOf(this.d.now());
    for (let i = 0; i < max; i++) {
      if (await this.d.cache.setIfAbsent(`ports:limit:${kind}:${accountId}:${day}:${i}`, '1', 2 * 86_400)) return;
    }
    throw new HttpError(429, 'RATE_LIMITED', `You’ve sent ${max} ${what} today — thank you. Try again tomorrow.`);
  }

  private countedKey(accountId: string, facilityId: string): string {
    return `ports:counted:${accountId}:${facilityId}`;
  }

  /**
   * Store one anonymous observation (facility, rounded time, minutes, source). One driver counts
   * once per terminal per estimate window: a second manual report in that window is thanked, not
   * counted. GPS — the most trusted source — always counts. Returns whether it was stored.
   */
  private async addAnonymous(accountId: string, o: WaitTimeObservation): Promise<boolean> {
    const ttl = this.cfg.waits.windowMinutes * 60;
    const key = this.countedKey(accountId, o.facility_id);
    if (o.source === 'GEOFENCE_DWELL') await this.d.cache.set(key, '1', ttl);
    else if (!(await this.d.cache.setIfAbsent(key, '1', ttl))) return false;
    await this.d.store.addObservation({ ...o, observed_at: roundTime(o.observed_at, this.cfg.waits.roundMinutes) });
    return true;
  }

  private async record(accountId: string, o: WaitTimeObservation, thanks: string): Promise<PortReportResult> {
    const stored = await this.addAnonymous(accountId, o);
    return {
      recorded: stored,
      message: stored ? thanks : `You already added a wait for this terminal in the last ${this.cfg.waits.windowMinutes / 60} h — thank you.`,
      wait: await this.wait(o.facility_id),
    };
  }

  /** "Arrived at gate" → "Cleared the gate": the time between them is a gate wait (DRIVER_GATE_TIMES). */
  async gateEvent(accountId: string, facilityId: string, kind: 'ARRIVED_AT_GATE' | 'CLEARED_GATE'): Promise<PortReportResult> {
    this.requireRights();
    await this.terminalFacility(facilityId);
    await this.takeDailySlot('gate', accountId, this.cfg.limits.gateEvents, 'gate updates');
    const now = this.d.now();
    if (kind === 'ARRIVED_AT_GATE') {
      await this.d.store.addArrival({ account_id: accountId, facility_id: facilityId, at: now.toISOString() });
      return { recorded: true, message: 'Arrival noted. Tap “Cleared the gate” once you’re through — only the time between the two is kept.', wait: await this.wait(facilityId) };
    }
    const arrival = await this.d.store.takeArrival(accountId, facilityId, new Date(now.getTime() - this.cfg.waits.maxWaitMinutes * 60_000));
    if (!arrival) {
      return { recorded: false, message: 'We don’t have your arrival at this gate (or it was too long ago). Use “Report my wait” instead.', wait: await this.wait(facilityId) };
    }
    const minutes = Math.round((now.getTime() - Date.parse(arrival.at)) / 60_000);
    return this.record(
      accountId,
      { facility_id: facilityId, observed_at: now.toISOString(), wait_minutes: minutes, source: 'DRIVER_GATE_TIMES' },
      `Thanks — your ${minutes} min at the gate is now part of the estimate, without your name on it.`,
    );
  }

  /** "I waited N minutes" (DRIVER_REPORT). */
  async waitReport(accountId: string, facilityId: string, minutes: number): Promise<PortReportResult> {
    this.requireRights();
    await this.terminalFacility(facilityId);
    if (minutes > this.cfg.waits.maxWaitMinutes) throw new BadRequestError(`A gate wait over ${this.cfg.waits.maxWaitMinutes} minutes can’t be right — check the number.`);
    await this.takeDailySlot('wait', accountId, this.cfg.limits.waitReports, 'wait reports');
    return this.record(
      accountId,
      { facility_id: facilityId, observed_at: this.d.now().toISOString(), wait_minutes: minutes, source: 'DRIVER_REPORT' },
      'Thanks — your wait is now part of the estimate, without your name on it.',
    );
  }

  /** "The gate is actually moving fast / stopped" — shapes the estimate and is named in it. */
  async correction(accountId: string, facilityId: string, kind: WaitCorrectionKind): Promise<PortReportResult> {
    this.requireRights();
    await this.terminalFacility(facilityId);
    const window = this.cfg.waits.correctionWindowMinutes;
    if (!(await this.d.cache.setIfAbsent(`ports:corrected:${accountId}:${facilityId}`, '1', window * 60))) {
      return { recorded: false, message: `You already told us about this gate in the last ${window} min — thank you.`, wait: await this.wait(facilityId) };
    }
    await this.takeDailySlot('correction', accountId, this.cfg.limits.corrections, 'gate corrections');
    await this.d.store.addCorrection({ facility_id: facilityId, at: roundTime(this.d.now().toISOString(), 1), kind });
    return {
      recorded: true,
      message: kind === 'STOPPED' ? 'Thanks — the estimate now shows drivers say the gate is stopped.' : 'Thanks — the estimate now shows drivers say the gate is moving fast.',
      wait: await this.wait(facilityId),
    };
  }

  // ---- opt-in GPS for one trip --------------------------------------------------------------

  private view(s: TrackingSessionRow, terminalName: string): TrackingSession {
    const until = new Date(s.expires_at).toISOString().slice(11, 16);
    return {
      id: s.id,
      terminal_id: s.terminal_id,
      state: s.state,
      started_at: s.started_at,
      expires_at: s.expires_at,
      zone: s.zone,
      message:
        s.state === 'ACTIVE'
          ? `Sharing your gate wait at ${terminalName} until you stop it, arrive, or ${until} UTC. Only positions within ${zoneDistanceText(s.zone.radius_m)} of the gate leave your phone, and only the wait time is kept.`
          : 'Not sharing.',
    };
  }

  private async terminalName(id: string): Promise<string> {
    return (await this.d.repo.facility(id))?.name ?? 'the terminal';
  }

  /** Start sharing for THIS trip. The driver's explicit consent (`consent: true`) is part of the request. */
  async startTracking(accountId: string, input: { terminal_id: string; move_id: string | null; consent: true }): Promise<TrackingSession> {
    this.requireRights();
    const { record, facility } = await this.terminalFacility(input.terminal_id);
    const move = input.move_id === null ? null : record.moves.find((m) => m.id === input.move_id);
    if (move === undefined) throw new BadRequestError(`${facility.name} has no move "${input.move_id}"`);
    const { target } = this.moveTarget(facility, move);
    if (!target.coords) throw new HttpError(422, 'FACILITY_NO_TRUCK_ENTRANCE', target.message);
    const now = this.d.now();
    const dayStart = new Date(Date.parse(`${dayOf(now)}T00:00:00.000Z`));
    if ((await this.d.store.sessionsStartedSince(accountId, dayStart)) >= this.cfg.limits.trackingSessions) {
      throw new HttpError(429, 'RATE_LIMITED', `You’ve shared ${this.cfg.limits.trackingSessions} trips today — thank you. Try again tomorrow.`);
    }
    // One session at a time: starting a new trip ends the previous one.
    const previous = await this.d.store.activeSession(accountId);
    if (previous) await this.close(previous, 'STOPPED', now);
    const row: TrackingSessionRow = {
      id: randomUUID(),
      account_id: accountId,
      terminal_id: record.facility_id,
      move_id: move?.id ?? null,
      state: 'ACTIVE',
      started_at: now.toISOString(),
      expires_at: new Date(now.getTime() + this.cfg.tracking.maxSessionHours * 3_600_000).toISOString(),
      ended_at: null,
      zone: { center: target.coords, radius_m: this.cfg.tracking.zoneRadiusM },
      contributed: false,
    };
    await this.d.store.createSession(row);
    return this.view(row, facility.name);
  }

  /** The caller's own session, or 404 — another driver's session id reveals nothing. */
  private async own(accountId: string, sessionId: string): Promise<TrackingSessionRow> {
    const s = await this.d.store.session(sessionId);
    if (!s || s.account_id !== accountId) throw new NotFoundError('Tracking session not found');
    return s;
  }

  /** Points inside the zone and the session's time are stored (raw, retention-limited); the rest are discarded unseen. */
  async addPoints(accountId: string, sessionId: string, points: ReadonlyArray<{ t: string; lng: number; lat: number; accuracy_m: number | null }>): Promise<TrackingPointsAck> {
    this.requireRights();
    const s = await this.own(accountId, sessionId);
    const now = this.d.now();
    if (s.state === 'ACTIVE' && Date.parse(s.expires_at) <= now.getTime()) await this.close(s, 'EXPIRED', now);
    if (s.state !== 'ACTIVE' || Date.parse(s.expires_at) <= now.getTime()) {
      throw new HttpError(409, 'TRACKING_ENDED', 'This sharing session has ended — nothing more is recorded.');
    }
    const from = Date.parse(s.started_at) - 60_000;
    const to = Math.min(now.getTime(), Date.parse(s.expires_at)) + 60_000;
    const keep: TracePoint[] = points
      .filter((p) => {
        const t = Date.parse(p.t);
        return t >= from && t <= to && haversineM({ lng: p.lng, lat: p.lat }, s.zone.center) <= s.zone.radius_m;
      })
      .map((p) => ({ t: new Date(p.t).toISOString(), lng: p.lng, lat: p.lat, accuracy_m: p.accuracy_m }));
    if ((await this.d.store.countPoints(s.id)) + keep.length > MAX_POINTS_PER_SESSION) {
      throw new HttpError(409, 'TRACKING_LIMIT', 'This trip has sent as many positions as one gate visit needs.');
    }
    await this.d.store.addPoints(s.id, keep);
    return { accepted: keep.length, discarded: points.length - keep.length };
  }

  /** Stop now. Always allowed (also when collection is switched off): stopping is the driver's privacy control. */
  async stopTracking(accountId: string, sessionId: string): Promise<TrackingStopResult> {
    const s = await this.own(accountId, sessionId);
    if (s.state !== 'ACTIVE') return { state: s.state, contributed: s.contributed, message: 'Already stopped — nothing more is being shared.' };
    const now = this.d.now();
    const state = Date.parse(s.expires_at) <= now.getTime() ? 'EXPIRED' : 'STOPPED';
    const r = await this.close(s, state, now);
    return {
      state,
      contributed: r.contributed,
      message: r.contributed
        ? 'Stopped. Your wait at the gate (the time only) is now part of the estimate.'
        : 'Stopped. Not enough of the trip was near the gate to measure a wait, so nothing was added.',
    };
  }

  async currentTracking(accountId: string): Promise<TrackingSession | null> {
    const s = await this.d.store.activeSession(accountId);
    if (!s) return null;
    if (Date.parse(s.expires_at) <= this.d.now().getTime()) {
      await this.close(s, 'EXPIRED', this.d.now());
      return null;
    }
    return this.view(s, await this.terminalName(s.terminal_id));
  }

  /** Close a session (once, whoever gets there first) and turn its points into one anonymous observation. */
  private async close(s: TrackingSessionRow, state: 'STOPPED' | 'EXPIRED', now: Date): Promise<{ contributed: boolean }> {
    const row = await this.d.store.closeSession(s.id, state, now.toISOString());
    if (!row || !this.rights().allowed) return { contributed: false };
    const t = this.cfg.tracking;
    const dwell = gateDwell(await this.d.store.points(row.id), row.zone.center, {
      queueRadiusM: t.queueRadiusM,
      gateRadiusM: t.gateRadiusM,
      minPoints: t.minPoints,
      maxWaitMinutes: this.cfg.waits.maxWaitMinutes,
    });
    if (!dwell) return { contributed: false };
    await this.addAnonymous(row.account_id, { facility_id: row.terminal_id, observed_at: dwell.gate_at, wait_minutes: dwell.wait_minutes, source: 'GEOFENCE_DWELL' });
    await this.d.store.markContributed(row.id);
    return { contributed: true };
  }

  // ---- maintenance (worker) -----------------------------------------------------------------

  /** Expire overdue sessions (contributing what they measured) and purge raw individual data past retention. */
  async maintenance(): Promise<PortMaintenanceReport> {
    const now = this.d.now();
    const overdue = await this.d.store.overdueSessions(now);
    let fromExpired = 0;
    for (const s of overdue) if ((await this.close(s, 'EXPIRED', now)).contributed) fromExpired++;
    const purged = await this.d.store.purge({
      rawBefore: new Date(now.getTime() - this.cfg.tracking.rawRetentionDays * DAY_MS),
      // An arrival older than the longest possible wait can never pair with "cleared".
      arrivalsBefore: new Date(now.getTime() - this.cfg.waits.maxWaitMinutes * 60_000),
    });
    return {
      ran_at: now.toISOString(),
      sessions_expired: overdue.length,
      observations_from_expired: fromExpired,
      raw_sessions_purged: purged.sessions,
      raw_points_purged: purged.points,
      raw_gate_events_purged: purged.gateEvents,
    };
  }

  /** Ops: every directory record, whether its facility exists, and its freshness. */
  async directoryView(): Promise<{ version: string; records: Array<{ facility_id: string; port_area: string; facility_found: boolean; freshness: Freshness }>; status_provider: string; rights: { allowed: boolean; reason: string } }> {
    const records = [];
    for (const r of this.d.directory.records) {
      records.push({ facility_id: r.facility_id, port_area: PORT_AREA_TEXT[r.port_area], facility_found: (await this.d.repo.facility(r.facility_id)) !== null, freshness: this.freshness(r) });
    }
    return { version: this.d.directory.version, records, status_provider: this.d.status.name, rights: this.rights() };
  }
}
