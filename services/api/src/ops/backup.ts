import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';

const run = promisify(execFile);

/**
 * Database backups (Phase 13): a daily `pg_dump` (custom format) of the whole database —
 * facilities, restrictions bookkeeping, contributions, sponsored, metrics, the meter, the
 * validation log — kept for `retentionDays` (30) and then deleted. Each backup has a manifest:
 * sha256, size, schema version, and the row count of every table in the same snapshot the dump
 * was taken from, so a restore can be checked table by table.
 *
 * Tables in `excludeTableData` (raw Phase 11 GPS points) are backed up as structure only: a backup
 * must not keep raw driver location traces past the retention the live database enforces.
 *
 * The restore drill restores a backup into a scratch database on the same server, checks the
 * checksum, the schema version and every table's row count against the manifest, then drops it.
 */
export interface BackupSettings {
  dir: string;
  retentionDays: number;
  pgBinDir: string | null;
  excludeTableData: readonly string[];
}

export interface BackupManifest {
  file: string;
  created_at: string;
  environment: string;
  database: string;
  sha256: string;
  bytes: number;
  schema_version: string | null;
  /** Rows per table in the dumped snapshot. */
  tables: Record<string, number>;
  /** Structure only, no rows (raw individual data with its own short retention). */
  excluded_table_data: string[];
  pg_dump: string;
}

export interface BackupResult {
  file: string;
  manifest: BackupManifest;
  /** Backups deleted for being older than the retention. */
  pruned: string[];
}

const NAME = /^drayvision-([a-z]+)-(\d{8}T\d{6}Z)\.dump$/;
const stampOf = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const parseStamp = (s: string): number => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);

const bin = (s: Pick<BackupSettings, 'pgBinDir'>, tool: 'pg_dump' | 'pg_restore'): string => (s.pgBinDir ? join(s.pgBinDir, tool) : tool);

/**
 * The pg_dump / pg_restore versions (`pg_dump (PostgreSQL) 16.x`). Throws when either tool is
 * missing: the worker checks this at startup so a missing client package is an alert on day one,
 * not a failed backup at 3 a.m. the next day.
 */
export async function pgToolVersions(s: Pick<BackupSettings, 'pgBinDir'>): Promise<{ pg_dump: string; pg_restore: string }> {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const version = async (tool: 'pg_dump' | 'pg_restore'): Promise<string> => (await run(bin(s, tool), ['--version'], { env })).stdout.trim();
  return { pg_dump: await version('pg_dump'), pg_restore: await version('pg_restore') };
}

/** libpq environment for a connection URL — the password never appears on a command line. */
export function pgEnv(databaseUrl: string, database?: string): NodeJS.ProcessEnv {
  const u = new URL(databaseUrl);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', PGHOST: u.hostname || 'localhost', PGPORT: u.port || '5432', PGDATABASE: database ?? decodeURIComponent(u.pathname.replace(/^\//, '')) };
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const ssl = u.searchParams.get('sslmode');
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

function withDatabase(databaseUrl: string, database: string): string {
  const u = new URL(databaseUrl);
  u.pathname = `/${database}`;
  return u.toString();
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

async function tableCounts(client: pg.ClientBase): Promise<Record<string, number>> {
  const t = await client.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  const out: Record<string, number> = {};
  for (const { table_name } of t.rows) {
    if (table_name === 'spatial_ref_sys') continue; // PostGIS reference data, recreated by the extension
    const r = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${table_name.replace(/"/g, '""')}"`);
    out[table_name] = Number(r.rows[0]!.n);
  }
  return out;
}

export async function runBackup(opts: { databaseUrl: string; environment: string; settings: BackupSettings; now: Date }): Promise<BackupResult> {
  const s = opts.settings;
  await mkdir(s.dir, { recursive: true });
  const name = `drayvision-${opts.environment}-${stampOf(opts.now)}.dump`;
  const file = join(s.dir, name);
  const partial = `${file}.partial`;
  const client = new pg.Client({ connectionString: opts.databaseUrl });
  await client.connect();
  let manifest: BackupManifest;
  try {
    // One snapshot for the dump AND the row counts, so the manifest describes exactly what was dumped.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const snapshot = (await client.query<{ s: string }>('SELECT pg_export_snapshot() AS s')).rows[0]!.s;
    const tables = await tableCounts(client);
    const schema = await client
      .query<{ v: string | null }>('SELECT max(version) AS v FROM schema_migrations')
      .then((r) => r.rows[0]?.v ?? null)
      .catch(() => null);
    const args = ['--format=custom', '--no-owner', '--no-privileges', `--snapshot=${snapshot}`, `--file=${partial}`, ...s.excludeTableData.map((t) => `--exclude-table-data=${t}`)];
    await run(bin(s, 'pg_dump'), args, { env: pgEnv(opts.databaseUrl), maxBuffer: 16 * 1024 * 1024 });
    const version = (await run(bin(s, 'pg_dump'), ['--version'], { env: pgEnv(opts.databaseUrl) })).stdout.trim();
    await client.query('COMMIT');
    await rename(partial, file);
    const bytes = (await stat(file)).size;
    manifest = {
      file: name,
      created_at: opts.now.toISOString(),
      environment: opts.environment,
      database: pgEnv(opts.databaseUrl).PGDATABASE!,
      sha256: await sha256File(file),
      bytes,
      schema_version: schema,
      tables,
      excluded_table_data: [...s.excludeTableData],
      pg_dump: version,
    };
    await writeFile(`${file}.json`, JSON.stringify(manifest, null, 2) + '\n');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    await rm(partial, { force: true });
    throw e;
  } finally {
    await client.end();
  }
  const pruned = await pruneBackups(s, opts.environment, opts.now);
  return { file, manifest, pruned };
}

/** Delete this environment's backups (and manifests) older than the retention. */
export async function pruneBackups(s: BackupSettings, environment: string, now: Date): Promise<string[]> {
  const cutoff = now.getTime() - s.retentionDays * 86_400_000;
  const pruned: string[] = [];
  for (const f of await readdir(s.dir).catch(() => [] as string[])) {
    const m = NAME.exec(f);
    if (!m || m[1] !== environment) continue;
    if (parseStamp(m[2]!) < cutoff) {
      await rm(join(s.dir, f), { force: true });
      await rm(join(s.dir, `${f}.json`), { force: true });
      pruned.push(f);
    }
  }
  return pruned.sort();
}

export interface DrillResult {
  ok: boolean;
  file: string;
  scratch_database: string;
  checksum_ok: boolean;
  schema_version: { expected: string | null; restored: string | null };
  tables: Array<{ table: string; expected: number; restored: number | null; ok: boolean }>;
  problems: string[];
  duration_ms: number;
}

/** Restore a backup into a scratch database, check it against its manifest, drop the scratch database. */
export async function restoreDrill(opts: { databaseUrl: string; dumpFile: string; settings: BackupSettings; now: Date }): Promise<DrillResult> {
  const started = Date.now();
  const manifest = JSON.parse(await readFile(`${opts.dumpFile}.json`, 'utf8')) as BackupManifest;
  const scratch = `drayvision_restore_drill_${stampOf(opts.now).toLowerCase()}`;
  const result: DrillResult = { ok: false, file: manifest.file, scratch_database: scratch, checksum_ok: false, schema_version: { expected: manifest.schema_version, restored: null }, tables: [], problems: [], duration_ms: 0 };
  result.checksum_ok = (await sha256File(opts.dumpFile)) === manifest.sha256;
  if (!result.checksum_ok) {
    result.problems.push('checksum mismatch: the backup file is not the file that was written');
    result.duration_ms = Date.now() - started;
    return result;
  }
  const admin = new pg.Client({ connectionString: opts.databaseUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`);
    await admin.query(`CREATE DATABASE "${scratch}"`);
    try {
      await run(bin(opts.settings, 'pg_restore'), ['--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${scratch}`, opts.dumpFile], {
        env: pgEnv(opts.databaseUrl, scratch),
        maxBuffer: 16 * 1024 * 1024,
      });
      const restored = new pg.Client({ connectionString: withDatabase(opts.databaseUrl, scratch) });
      await restored.connect();
      try {
        const counts = await tableCounts(restored);
        result.schema_version.restored = await restored
          .query<{ v: string | null }>('SELECT max(version) AS v FROM schema_migrations')
          .then((r) => r.rows[0]?.v ?? null)
          .catch(() => null);
        for (const [table, n] of Object.entries(manifest.tables)) {
          const expected = manifest.excluded_table_data.includes(table) ? 0 : n;
          const got = counts[table] ?? null;
          result.tables.push({ table, expected, restored: got, ok: got === expected });
        }
        for (const t of Object.keys(counts)) if (!(t in manifest.tables)) result.problems.push(`restored table "${t}" is not in the manifest`);
      } finally {
        await restored.end();
      }
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
    }
  } catch (e) {
    result.problems.push(`restore failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await admin.end();
  }
  for (const t of result.tables) if (!t.ok) result.problems.push(`table "${t.table}": expected ${t.expected} rows, restored ${t.restored ?? 'none'}`);
  if (result.schema_version.restored !== result.schema_version.expected) result.problems.push(`schema version: expected ${result.schema_version.expected}, restored ${result.schema_version.restored}`);
  result.ok = result.problems.length === 0;
  result.duration_ms = Date.now() - started;
  return result;
}

/** The newest backup of this environment in the directory, or null. */
export async function latestBackup(dir: string, environment: string): Promise<string | null> {
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => NAME.exec(f)?.[1] === environment).sort();
  return files.length ? join(dir, files[files.length - 1]!) : null;
}
