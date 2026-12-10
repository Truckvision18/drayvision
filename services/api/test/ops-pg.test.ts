/**
 * Phase 13 on Postgres (opt-in: PG_IT_URL, e.g. the compose db — `make test-pg`). Each run makes a
 * fresh database, migrates it, and drops it after:
 *
 *  - the meter is shared: two processes enforce the budget on what BOTH spent;
 *  - alerts are de-duplicated across processes;
 *  - reports are generated once per period; retention and backup runs are logged;
 *  - the backup + restore drill: a daily pg_dump restored into a scratch database matches its
 *    manifest table by table; raw GPS tables are structure-only; a corrupted backup fails the
 *    drill; backups older than 30 days are pruned.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { Meter } from '../src/cache/meter.js';
import { PgMeterStore } from '../src/cache/meterStore.js';
import { applyMigrations } from '../src/db/migrations.js';
import { Alerter, PgAlertStore } from '../src/ops/alerts.js';
import { pgToolVersions, pruneBackups, restoreDrill, runBackup, type BackupSettings } from '../src/ops/backup.js';
import { latestMigration } from '../src/ops/readiness.js';
import { PgOpsStore } from '../src/ops/store.js';

const PG = process.env.PG_IT_URL;
const suite = PG ? describe : describe.skip;

const withDb = (url: string, db: string): string => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const PG_BIN = ['/usr/lib/postgresql/16/bin', '/usr/lib/postgresql/17/bin'].find((d) => existsSync(join(d, 'pg_dump'))) ?? null;

suite('Phase 13 on Postgres', () => {
  const name = `drayvision_ops_it_${randomUUID().slice(0, 8)}`;
  let url = '';
  let pool: pg.Pool;
  let dir = '';

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: PG });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    await admin.end();
    url = withDb(PG!, name);
    await applyMigrations(url, () => undefined);
    pool = new pg.Pool({ connectionString: url, max: 4 });
    dir = await mkdtemp(join(tmpdir(), 'drayvision-backups-'));
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: PG });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('every migration is applied, up to the newest file (what readiness requires)', async () => {
    const { rows } = await pool.query<{ v: string }>('SELECT max(version) AS v FROM schema_migrations');
    expect(rows[0]!.v).toBe(latestMigration());
    expect(rows[0]!.v).toBe('009_ops');
  });

  it('the meter is shared: each process enforces the budget on what the whole deployment spent', async () => {
    const budgets = loadConfig('test', { budgets: { monthlyUsd: { total: 7 } } }, {}).budgets;
    const now = () => new Date('2026-12-07T10:00:00.000Z');
    const api1 = new Meter(budgets, { store: new PgMeterStore(pool), now });
    const api2 = new Meter(budgets, { store: new PgMeterStore(pool), now });
    api1.recordCall('imagery', 600); // $4.20
    api2.recordCall('imagery', 450); // $3.15 — neither alone is at 100 %
    expect(api1.activeDegradation()).toEqual([]);
    expect(api2.activeDegradation()).toEqual([]);
    await Promise.all([api1.sync(), api2.sync()]);
    await api1.sync(); // read back what api2 wrote
    expect(api1.totalFraction()).toBeCloseTo(1.05, 6);
    expect(api1.activeDegradation()).toEqual(['STREET_VIEW_FALLBACK_OFF', 'TILE_PREFETCH_OFF']);
    expect(api2.activeDegradation()).toEqual(['STREET_VIEW_FALLBACK_OFF', 'TILE_PREFETCH_OFF']);
    // …and it survives a restart: a new process loads the month from the store.
    const restarted = new Meter(budgets, { store: new PgMeterStore(pool), now });
    await restarted.sync();
    expect(restarted.snapshot().calls.imagery).toBe(1050);
    const rows = await restarted.days('2026-12-01', '2026-12-31');
    expect(rows).toEqual([expect.objectContaining({ day: '2026-12-07', provider: 'imagery', calls: 1050 })]);
  });

  it('alerts are de-duplicated across processes (one webhook post per alert, not per replica)', async () => {
    const posts: string[] = [];
    const mk = () =>
      new Alerter({
        store: new PgAlertStore(pool),
        log: silent,
        environment: 'test',
        webhookUrl: 'https://hooks.example.invalid/x',
        webhookTimeoutMs: 1_000,
        repeatAfterMinutes: 60,
        fetch: async (_u, init) => (posts.push(init.body), { ok: true, status: 200 }),
      });
    const [a, b] = [mk(), mk()];
    const results = await Promise.all([a.raise({ kind: 'FEED_STALE', key: 'ny511:2026-12-07T09:00:00Z', summary: 'stale' }), b.raise({ kind: 'FEED_STALE', key: 'ny511:2026-12-07T09:00:00Z', summary: 'stale' })]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(posts).toHaveLength(1);
    const recent = await a.recent({ minSeverity: 'HIGH' });
    expect(recent).toEqual([expect.objectContaining({ kind: 'FEED_STALE', severity: 'HIGH', delivered: true })]);
  });

  it('reports are stored once per period; retention and backup runs are logged', async () => {
    const ops = new PgOpsStore(pool);
    const report = { kind: 'WEEKLY_COST' as const, period_start: '2026-11-30', period_end: '2026-12-06', generated_at: '2026-12-07T06:00:00.000Z', body: { total_usd: 12.5 }, text: 'page' };
    expect(await ops.putReport(report)).toBe(true);
    expect(await ops.putReport({ ...report, text: 'again' })).toBe(false);
    expect(await ops.report('WEEKLY_COST', '2026-11-30')).toEqual(report);
    await ops.logRetention({ job: 'ports', ran_at: '2026-12-07T03:00:00.000Z', ok: true, report: { raw_points_deleted: 812, sessions_deleted: 4 }, error: null });
    expect(await ops.retention(5, 'ports')).toEqual([{ job: 'ports', ran_at: '2026-12-07T03:00:00.000Z', ok: true, report: { raw_points_deleted: 812, sessions_deleted: 4 }, error: null }]);
  });

  it("the worker's startup check finds pg_dump / pg_restore, and fails loudly where they are missing", async () => {
    const v = await pgToolVersions({ pgBinDir: PG_BIN });
    expect(v.pg_dump).toMatch(/^pg_dump \(PostgreSQL\) \d+/);
    expect(v.pg_restore).toMatch(/^pg_restore \(PostgreSQL\) \d+/);
    await expect(pgToolVersions({ pgBinDir: '/nonexistent/pg/bin' })).rejects.toThrow(/ENOENT/);
  });

  describe('backup + restore drill', () => {
    const settings = (): BackupSettings => ({ dir, retentionDays: 30, pgBinDir: PG_BIN, excludeTableData: ['port_trace_points', 'port_tracking_sessions', 'port_gate_events'] });

    beforeAll(async () => {
      // A little of everything the pilot keeps: facilities, metrics, a validation-log row, and raw GPS.
      await pool.query(
        `INSERT INTO facilities (id, name, kind, geom, street_address) VALUES ('t-1', 'Fixture Terminal', 'PORT_TERMINAL', ST_GeogFromText('POINT(-74.15 40.68)'), '1 Fixture Way'),
                                                                            ('t-2', 'Fixture Yard', 'YARD', ST_GeogFromText('POINT(-74.12 40.69)'), '2 Fixture Way')`,
      );
      await pool.query(`INSERT INTO driver_activity_days (day, driver_key) VALUES ('2026-12-06', 'k1'), ('2026-12-06', 'k2'), ('2026-12-07', 'k1')`);
      await pool.query(`INSERT INTO metric_counters (name, day, value) VALUES ('route_sessions', '2026-12-06', 41)`);
      await pool.query(
        `INSERT INTO port_tracking_sessions (id, account_id, terminal_id, state, started_at, expires_at, zone_lng, zone_lat, zone_radius_m)
         VALUES ('s-1', 'acct-1', 't-1', 'ACTIVE', now(), now() + interval '4 hours', -74.15, 40.68, 800)`,
      );
      await pool.query(`INSERT INTO port_trace_points (session_id, t, lng, lat) SELECT 's-1', now() - (g || ' seconds')::interval, -74.15 + g * 1e-5, 40.68 FROM generate_series(1, 25) g`);
      await pool.query(`INSERT INTO port_gate_events (account_id, facility_id, kind, at) VALUES ('acct-1', 't-1', 'ARRIVED_AT_GATE', now())`);
    });

    it('a daily backup restores into a scratch database that matches its manifest — raw GPS tables structure-only', async () => {
      const now = new Date('2026-12-07T04:00:00.000Z');
      const b = await runBackup({ databaseUrl: url, environment: 'pilot', settings: settings(), now });
      expect(b.file).toBe(join(dir, 'drayvision-pilot-20261207T040000Z.dump'));
      expect(b.manifest).toMatchObject({ file: 'drayvision-pilot-20261207T040000Z.dump', environment: 'pilot', database: name, schema_version: '009_ops', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(b.manifest.tables).toMatchObject({ facilities: 2, driver_activity_days: 3, metric_counters: 1, port_trace_points: 25, port_tracking_sessions: 1, port_gate_events: 1, meter_daily: 1 });
      expect(b.manifest.excluded_table_data).toEqual(['port_trace_points', 'port_tracking_sessions', 'port_gate_events']);

      const drill = await restoreDrill({ databaseUrl: url, dumpFile: b.file, settings: settings(), now: new Date('2026-12-07T04:05:00.000Z') });
      expect(drill.problems).toEqual([]);
      expect(drill).toMatchObject({ ok: true, checksum_ok: true, schema_version: { expected: '009_ops', restored: '009_ops' } });
      const t = Object.fromEntries(drill.tables.map((x) => [x.table, [x.expected, x.restored]]));
      expect(t).toMatchObject({ facilities: [2, 2], driver_activity_days: [3, 3], metric_counters: [1, 1], meter_daily: [1, 1] });
      // Raw individual GPS points / sessions / gate taps are NOT in backups: the 30-day backup
      // retention must not outlive the shorter raw-trace retention the live database enforces.
      expect(t).toMatchObject({ port_trace_points: [0, 0], port_tracking_sessions: [0, 0], port_gate_events: [0, 0] });
      // The scratch database is gone again.
      const left = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'drayvision_restore_drill_%'`);
      expect(left.rows[0]!.n).toBe(0);

      // A backup run and its drill are what the ops store records (backupOnce does this in the worker).
      const ops = new PgOpsStore(pool);
      await ops.logBackup({ kind: 'BACKUP', started_at: now.toISOString(), finished_at: now.toISOString(), ok: true, file: b.manifest.file, bytes: b.manifest.bytes, sha256: b.manifest.sha256, details: {}, error: null });
      await ops.logBackup({ kind: 'RESTORE_DRILL', started_at: now.toISOString(), finished_at: now.toISOString(), ok: drill.ok, file: drill.file, bytes: null, sha256: null, details: { ...drill }, error: null });
      expect((await ops.backups(5)).map((r) => [r.kind, r.ok])).toEqual([
        ['RESTORE_DRILL', true],
        ['BACKUP', true],
      ]);
    }, 120_000);

    it('a corrupted or truncated backup fails the drill loudly', async () => {
      const b = await runBackup({ databaseUrl: url, environment: 'pilot', settings: settings(), now: new Date('2026-12-07T05:00:00.000Z') });
      await appendFile(b.file, Buffer.from('bit rot'));
      const drill = await restoreDrill({ databaseUrl: url, dumpFile: b.file, settings: settings(), now: new Date('2026-12-07T05:05:00.000Z') });
      expect(drill).toMatchObject({ ok: false, checksum_ok: false, problems: ['checksum mismatch: the backup file is not the file that was written'] });
    }, 120_000);

    it('keeps 30 days of backups: older ones (and their manifests) are pruned', async () => {
      for (const stamp of ['20261101T040000Z', '20261106T040000Z', '20261108T040000Z']) {
        await writeFile(join(dir, `drayvision-pilot-${stamp}.dump`), 'old');
        await writeFile(join(dir, `drayvision-pilot-${stamp}.dump.json`), '{}');
      }
      await writeFile(join(dir, 'drayvision-prod-20261101T040000Z.dump'), 'another environment: not ours to prune');
      const pruned = await pruneBackups(settings(), 'pilot', new Date('2026-12-07T04:00:00.000Z'));
      expect(pruned).toEqual(['drayvision-pilot-20261101T040000Z.dump', 'drayvision-pilot-20261106T040000Z.dump']);
      const files = await readdir(dir);
      expect(files).toContain('drayvision-pilot-20261108T040000Z.dump');
      expect(files).toContain('drayvision-prod-20261101T040000Z.dump');
      expect(files).not.toContain('drayvision-pilot-20261101T040000Z.dump.json');
    });
  });
});
