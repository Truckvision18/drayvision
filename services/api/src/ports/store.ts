import { WaitTimeObservationSchema, type LngLat, type WaitTimeObservation } from '@drayvision/shared';
import type pg from 'pg';
import type { TracePoint } from './dwell.js';
import type { WaitCorrection } from './estimate.js';

/**
 * One driver's opt-in "share my gate wait" session — RAW, individual data. It lives in the store
 * only until `ports.tracking.rawRetentionDays` and no route ever returns its points: the API
 * returns the driver their own session's times and zone, nothing else.
 */
export interface TrackingSessionRow {
  id: string;
  account_id: string;
  terminal_id: string;
  move_id: string | null;
  state: 'ACTIVE' | 'STOPPED' | 'EXPIRED';
  started_at: string;
  expires_at: string;
  ended_at: string | null;
  /** The app sends only points inside this circle; its center is the move's gate. */
  zone: { center: LngLat; radius_m: number };
  /** Whether the session produced an (anonymous) wait observation. */
  contributed: boolean;
}

/** "Arrived at gate", kept only until the same driver taps "cleared" (then both are deleted) or it can no longer pair. */
export interface GateArrival {
  account_id: string;
  facility_id: string;
  at: string;
}

export interface PurgeCounts {
  sessions: number;
  points: number;
  gateEvents: number;
}

/**
 * Phase 11 storage, in two halves that never meet in an API response:
 *  - anonymous aggregates: wait observations and corrections — facility, (rounded) time, minutes /
 *    kind, source. No account, device, session or position.
 *  - raw individual data: tracking sessions + their points, and unpaired gate arrivals — kept only
 *    to compute the aggregates, purged by maintenance.
 */
export interface PortStore {
  addObservation(o: WaitTimeObservation): Promise<void>;
  observations(facilityIds: readonly string[], since: Date): Promise<WaitTimeObservation[]>;
  addCorrection(c: WaitCorrection): Promise<void>;
  corrections(facilityIds: readonly string[], since: Date): Promise<WaitCorrection[]>;

  createSession(s: TrackingSessionRow): Promise<void>;
  session(id: string): Promise<TrackingSessionRow | null>;
  activeSession(accountId: string): Promise<TrackingSessionRow | null>;
  sessionsStartedSince(accountId: string, since: Date): Promise<number>;
  /** ACTIVE → STOPPED / EXPIRED. Returns the closed row only to the caller that closed it (null if it was already closed). */
  closeSession(id: string, state: 'STOPPED' | 'EXPIRED', at: string): Promise<TrackingSessionRow | null>;
  markContributed(id: string): Promise<void>;
  /** ACTIVE sessions past their expiry. */
  overdueSessions(now: Date): Promise<TrackingSessionRow[]>;
  addPoints(sessionId: string, points: readonly TracePoint[]): Promise<void>;
  countPoints(sessionId: string): Promise<number>;
  /** For the dwell computation only. No route returns points. */
  points(sessionId: string): Promise<TracePoint[]>;

  addArrival(a: GateArrival): Promise<void>;
  /** Removes and returns the driver's latest arrival at the facility since `since`. */
  takeArrival(accountId: string, facilityId: string, since: Date): Promise<GateArrival | null>;

  /** Deletes closed sessions (with their points) started before `rawBefore`, and arrivals before `arrivalsBefore`. */
  purge(opts: { rawBefore: Date; arrivalsBefore: Date }): Promise<PurgeCounts>;
}

export class MemoryPortStore implements PortStore {
  private readonly obs: WaitTimeObservation[] = [];
  private readonly corr: WaitCorrection[] = [];
  private readonly sessions = new Map<string, TrackingSessionRow>();
  private readonly pts = new Map<string, TracePoint[]>();
  private arrivals: GateArrival[] = [];

  constructor(seed: { observations?: WaitTimeObservation[] } = {}) {
    for (const o of seed.observations ?? []) this.obs.push(WaitTimeObservationSchema.parse(o));
  }

  async addObservation(o: WaitTimeObservation): Promise<void> {
    this.obs.push(WaitTimeObservationSchema.parse(o));
  }
  async observations(ids: readonly string[], since: Date): Promise<WaitTimeObservation[]> {
    const t = since.toISOString();
    return this.obs.filter((o) => ids.includes(o.facility_id) && o.observed_at >= t).map((o) => ({ ...o }));
  }
  async addCorrection(c: WaitCorrection): Promise<void> {
    this.corr.push({ ...c });
  }
  async corrections(ids: readonly string[], since: Date): Promise<WaitCorrection[]> {
    const t = since.toISOString();
    return this.corr.filter((c) => ids.includes(c.facility_id) && c.at >= t).map((c) => ({ ...c }));
  }

  async createSession(s: TrackingSessionRow): Promise<void> {
    if (this.sessions.has(s.id)) throw new Error(`duplicate session ${s.id}`);
    if (s.state === 'ACTIVE' && (await this.activeSession(s.account_id))) throw new Error('one active session per account');
    this.sessions.set(s.id, structuredClone(s));
    this.pts.set(s.id, []);
  }
  async session(id: string): Promise<TrackingSessionRow | null> {
    const s = this.sessions.get(id);
    return s ? structuredClone(s) : null;
  }
  async activeSession(accountId: string): Promise<TrackingSessionRow | null> {
    const s = [...this.sessions.values()].find((x) => x.account_id === accountId && x.state === 'ACTIVE');
    return s ? structuredClone(s) : null;
  }
  async sessionsStartedSince(accountId: string, since: Date): Promise<number> {
    const t = since.toISOString();
    return [...this.sessions.values()].filter((s) => s.account_id === accountId && s.started_at >= t).length;
  }
  async closeSession(id: string, state: 'STOPPED' | 'EXPIRED', at: string): Promise<TrackingSessionRow | null> {
    const s = this.sessions.get(id);
    if (!s || s.state !== 'ACTIVE') return null;
    const next = { ...s, state, ended_at: at };
    this.sessions.set(id, next);
    return structuredClone(next);
  }
  async markContributed(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (s) this.sessions.set(id, { ...s, contributed: true });
  }
  async overdueSessions(now: Date): Promise<TrackingSessionRow[]> {
    const t = now.toISOString();
    return [...this.sessions.values()].filter((s) => s.state === 'ACTIVE' && s.expires_at <= t).map((s) => structuredClone(s));
  }
  async addPoints(sessionId: string, points: readonly TracePoint[]): Promise<void> {
    const list = this.pts.get(sessionId);
    if (!list) throw new Error(`no session ${sessionId}`);
    list.push(...points.map((p) => ({ ...p })));
  }
  async countPoints(sessionId: string): Promise<number> {
    return this.pts.get(sessionId)?.length ?? 0;
  }
  async points(sessionId: string): Promise<TracePoint[]> {
    return (this.pts.get(sessionId) ?? []).map((p) => ({ ...p })).sort((a, b) => a.t.localeCompare(b.t));
  }

  async addArrival(a: GateArrival): Promise<void> {
    this.arrivals.push({ ...a });
  }
  async takeArrival(accountId: string, facilityId: string, since: Date): Promise<GateArrival | null> {
    const t = since.toISOString();
    const mine = this.arrivals.filter((a) => a.account_id === accountId && a.facility_id === facilityId && a.at >= t).sort((a, b) => b.at.localeCompare(a.at));
    const latest = mine[0];
    if (!latest) return null;
    // Pairing consumes every arrival of this driver at this facility: none of them is needed any more.
    this.arrivals = this.arrivals.filter((a) => !(a.account_id === accountId && a.facility_id === facilityId));
    return { ...latest };
  }

  async purge(opts: { rawBefore: Date; arrivalsBefore: Date }): Promise<PurgeCounts> {
    const raw = opts.rawBefore.toISOString();
    let sessions = 0;
    let points = 0;
    for (const [id, s] of this.sessions) {
      if (s.state !== 'ACTIVE' && s.started_at < raw) {
        points += this.pts.get(id)?.length ?? 0;
        this.sessions.delete(id);
        this.pts.delete(id);
        sessions++;
      }
    }
    const before = this.arrivals.length;
    const cutoff = (opts.arrivalsBefore < opts.rawBefore ? opts.rawBefore : opts.arrivalsBefore).toISOString();
    this.arrivals = this.arrivals.filter((a) => a.at >= cutoff);
    return { sessions, points, gateEvents: before - this.arrivals.length };
  }

  /** Test hook: everything raw that is still stored (the privacy tests assert what's gone). */
  rawCounts(): { sessions: number; points: number; arrivals: number } {
    return { sessions: this.sessions.size, points: [...this.pts.values()].reduce((n, l) => n + l.length, 0), arrivals: this.arrivals.length };
  }
}

const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());

type SessionDbRow = {
  id: string;
  account_id: string;
  terminal_id: string;
  move_id: string | null;
  state: TrackingSessionRow['state'];
  started_at: Date;
  expires_at: Date;
  ended_at: Date | null;
  zone_lng: number;
  zone_lat: number;
  zone_radius_m: number;
  contributed: boolean;
};

const toSession = (r: SessionDbRow): TrackingSessionRow => ({
  id: r.id,
  account_id: r.account_id,
  terminal_id: r.terminal_id,
  move_id: r.move_id,
  state: r.state,
  started_at: iso(r.started_at)!,
  expires_at: iso(r.expires_at)!,
  ended_at: iso(r.ended_at),
  zone: { center: { lng: Number(r.zone_lng), lat: Number(r.zone_lat) }, radius_m: Number(r.zone_radius_m) },
  contributed: r.contributed,
});

const SESSION_COLS = 'id, account_id, terminal_id, move_id, state, started_at, expires_at, ended_at, zone_lng, zone_lat, zone_radius_m, contributed';

/** Postgres (migration 007). Observations and corrections have no column that could name a driver. */
export class PgPortStore implements PortStore {
  constructor(private readonly pool: pg.Pool) {}

  async addObservation(o: WaitTimeObservation): Promise<void> {
    const v = WaitTimeObservationSchema.parse(o);
    await this.pool.query('INSERT INTO wait_time_observations (facility_id, observed_at, wait_minutes, source) VALUES ($1, $2, $3, $4)', [v.facility_id, v.observed_at, v.wait_minutes, v.source]);
  }
  async observations(ids: readonly string[], since: Date): Promise<WaitTimeObservation[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.pool.query(
      'SELECT facility_id, observed_at, wait_minutes, source FROM wait_time_observations WHERE facility_id = ANY($1) AND observed_at >= $2 ORDER BY observed_at',
      [ids, since.toISOString()],
    );
    return rows.map((r) => WaitTimeObservationSchema.parse({ ...r, observed_at: iso(r.observed_at) }));
  }
  async addCorrection(c: WaitCorrection): Promise<void> {
    await this.pool.query('INSERT INTO wait_corrections (facility_id, at, kind) VALUES ($1, $2, $3)', [c.facility_id, c.at, c.kind]);
  }
  async corrections(ids: readonly string[], since: Date): Promise<WaitCorrection[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.pool.query('SELECT facility_id, at, kind FROM wait_corrections WHERE facility_id = ANY($1) AND at >= $2 ORDER BY at', [ids, since.toISOString()]);
    return rows.map((r) => ({ facility_id: r.facility_id, at: iso(r.at)!, kind: r.kind }));
  }

  async createSession(s: TrackingSessionRow): Promise<void> {
    await this.pool.query(
      `INSERT INTO port_tracking_sessions (${SESSION_COLS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [s.id, s.account_id, s.terminal_id, s.move_id, s.state, s.started_at, s.expires_at, s.ended_at, s.zone.center.lng, s.zone.center.lat, s.zone.radius_m, s.contributed],
    );
  }
  async session(id: string): Promise<TrackingSessionRow | null> {
    const { rows } = await this.pool.query<SessionDbRow>(`SELECT ${SESSION_COLS} FROM port_tracking_sessions WHERE id = $1`, [id]);
    return rows[0] ? toSession(rows[0]) : null;
  }
  async activeSession(accountId: string): Promise<TrackingSessionRow | null> {
    const { rows } = await this.pool.query<SessionDbRow>(`SELECT ${SESSION_COLS} FROM port_tracking_sessions WHERE account_id = $1 AND state = 'ACTIVE'`, [accountId]);
    return rows[0] ? toSession(rows[0]) : null;
  }
  async sessionsStartedSince(accountId: string, since: Date): Promise<number> {
    const { rows } = await this.pool.query('SELECT count(*)::int AS n FROM port_tracking_sessions WHERE account_id = $1 AND started_at >= $2', [accountId, since.toISOString()]);
    return rows[0].n as number;
  }
  async closeSession(id: string, state: 'STOPPED' | 'EXPIRED', at: string): Promise<TrackingSessionRow | null> {
    const { rows } = await this.pool.query<SessionDbRow>(
      `UPDATE port_tracking_sessions SET state = $2, ended_at = $3 WHERE id = $1 AND state = 'ACTIVE' RETURNING ${SESSION_COLS}`,
      [id, state, at],
    );
    return rows[0] ? toSession(rows[0]) : null;
  }
  async markContributed(id: string): Promise<void> {
    await this.pool.query('UPDATE port_tracking_sessions SET contributed = true WHERE id = $1', [id]);
  }
  async overdueSessions(now: Date): Promise<TrackingSessionRow[]> {
    const { rows } = await this.pool.query<SessionDbRow>(`SELECT ${SESSION_COLS} FROM port_tracking_sessions WHERE state = 'ACTIVE' AND expires_at <= $1`, [now.toISOString()]);
    return rows.map(toSession);
  }
  async addPoints(sessionId: string, points: readonly TracePoint[]): Promise<void> {
    if (points.length === 0) return;
    await this.pool.query(
      `INSERT INTO port_trace_points (session_id, t, lng, lat, accuracy_m)
       SELECT $1, x.t, x.lng, x.lat, x.accuracy_m FROM jsonb_to_recordset($2::jsonb) AS x(t timestamptz, lng double precision, lat double precision, accuracy_m double precision)`,
      [sessionId, JSON.stringify(points)],
    );
  }
  async countPoints(sessionId: string): Promise<number> {
    const { rows } = await this.pool.query('SELECT count(*)::int AS n FROM port_trace_points WHERE session_id = $1', [sessionId]);
    return rows[0].n as number;
  }
  async points(sessionId: string): Promise<TracePoint[]> {
    const { rows } = await this.pool.query('SELECT t, lng, lat, accuracy_m FROM port_trace_points WHERE session_id = $1 ORDER BY t', [sessionId]);
    return rows.map((r) => ({ t: iso(r.t)!, lng: Number(r.lng), lat: Number(r.lat), accuracy_m: r.accuracy_m === null ? null : Number(r.accuracy_m) }));
  }

  async addArrival(a: GateArrival): Promise<void> {
    await this.pool.query('INSERT INTO port_gate_events (account_id, facility_id, kind, at) VALUES ($1, $2, $3, $4)', [a.account_id, a.facility_id, 'ARRIVED_AT_GATE', a.at]);
  }
  async takeArrival(accountId: string, facilityId: string, since: Date): Promise<GateArrival | null> {
    // One statement: concurrent "cleared" taps can't both pair with the same arrival.
    const { rows } = await this.pool.query(
      `WITH gone AS (DELETE FROM port_gate_events WHERE account_id = $1 AND facility_id = $2 RETURNING at)
       SELECT max(at) AS at FROM gone WHERE at >= $3`,
      [accountId, facilityId, since.toISOString()],
    );
    const at = rows[0]?.at as Date | null | undefined;
    return at ? { account_id: accountId, facility_id: facilityId, at: iso(at)! } : null;
  }

  async purge(opts: { rawBefore: Date; arrivalsBefore: Date }): Promise<PurgeCounts> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const pts = await client.query(
        `DELETE FROM port_trace_points p USING port_tracking_sessions s
          WHERE p.session_id = s.id AND s.state <> 'ACTIVE' AND s.started_at < $1`,
        [opts.rawBefore.toISOString()],
      );
      const ses = await client.query(`DELETE FROM port_tracking_sessions WHERE state <> 'ACTIVE' AND started_at < $1`, [opts.rawBefore.toISOString()]);
      const cutoff = opts.arrivalsBefore < opts.rawBefore ? opts.rawBefore : opts.arrivalsBefore;
      const gate = await client.query('DELETE FROM port_gate_events WHERE at < $1', [cutoff.toISOString()]);
      await client.query('COMMIT');
      return { sessions: ses.rowCount ?? 0, points: pts.rowCount ?? 0, gateEvents: gate.rowCount ?? 0 };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
