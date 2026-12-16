import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { loadConfig } from '../config/index.js';

/**
 * Phase 13 deployment, checked without Docker: the pilot / prod compose files define the five
 * pilot services (+ a one-shot migrate) with restart policies, volumes for the database and the
 * restriction / facility data, in-network addresses, and nothing shared between environments.
 * (`docker compose up` itself needs Docker; this suite keeps the files honest wherever it runs.)
 */
const root = join(import.meta.dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

interface Service {
  image?: string;
  build?: { context: string; dockerfile: string };
  command?: string[];
  env_file?: Array<{ path: string; required: boolean }>;
  environment?: Record<string, string>;
  ports?: string[];
  volumes?: string[];
  depends_on?: Record<string, { condition: string }>;
  healthcheck?: { test?: string[]; disable?: boolean };
  restart?: string;
}
interface Compose {
  name: string;
  services: Record<string, Service>;
  volumes: Record<string, unknown>;
}
const compose = (p: string): Compose => parse(read(p), { merge: true }) as Compose;

const VALHALLA_DIGEST = 'ghcr.io/valhalla/valhalla-scripted@sha256:6238809f9dc3057743d70a20efd3911ec38e458bfa13a0601909b58f68dfd956';

describe.each(['pilot', 'prod'] as const)('infra/docker-compose.%s.yml', (env) => {
  const c = compose(`infra/docker-compose.${env}.yml`);
  const s = c.services;

  it('runs api, routing, worker, db and cache (plus a one-shot migrate), all restarted unless stopped', () => {
    expect(c.name).toBe(`drayvision-${env}`);
    expect(Object.keys(s).sort()).toEqual(['api', 'cache', 'db', 'migrate', 'routing', 'worker']);
    for (const name of ['api', 'routing', 'worker', 'db', 'cache']) expect(s[name]!.restart, name).toBe('unless-stopped');
    expect(s.migrate!.restart).toBe('no'); // one-shot: exits 0 once the schema is current
  });

  it('volumes for the database, the restriction / facility data, photos and backups', () => {
    expect(Object.keys(c.volumes).sort()).toEqual(['backups', 'contributions', 'db-data']);
    expect(s.db!.volumes).toEqual(['db-data:/var/lib/postgresql/data']);
    for (const name of ['api', 'worker']) {
      expect(s[name]!.volumes, name).toContain('../data:/app/data:ro'); // versioned datasets, read-only
      expect(s[name]!.volumes, name).toContain('../services/routing:/app/services/routing:ro'); // data-version.json
      expect(s[name]!.volumes, name).toContain('contributions:/app/var/contributions');
    }
    expect(s.worker!.volumes).toContain('backups:/app/var/backups');
    // …which is where the worker writes them.
    expect(loadConfig(env, env === 'prod' ? { budgets: { monthlyUsd: { total: 1 } } } : {}).ops.backups).toMatchObject({ enabled: true, dir: '/app/var/backups', retentionDays: 30 });
  });

  it(`its own environment: DRAYVISION_ENV=${env}, .env.${env} (required), in-network addresses`, () => {
    for (const name of ['api', 'worker']) {
      const svc = s[name]!;
      expect(svc.env_file).toEqual([{ path: `../.env.${env}`, required: true }]);
      expect(svc.environment).toMatchObject({
        DRAYVISION_ENV: env,
        DATABASE_URL: `postgres://\${POSTGRES_USER:-drayvision}:\${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env.${env}}@db:5432/\${POSTGRES_DB:-drayvision}`,
        REDIS_URL: 'redis://cache:6379',
        VALHALLA_URL: 'http://routing:8002',
      });
    }
    // The migrate container gets the database and nothing else (no provider keys).
    expect(s.migrate!.env_file).toBeUndefined();
    expect(Object.keys(s.migrate!.environment!)).toEqual(['DATABASE_URL']);
    expect(s.db!.environment!.POSTGRES_PASSWORD).toBe(`\${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env.${env}}`); // no default password
  });

  it('startup order: migrate after a healthy db; api after migrate + cache, and routing STARTED (it reports not-ready itself)', () => {
    expect(s.migrate!.depends_on).toEqual({ db: { condition: 'service_healthy' } });
    expect(s.api!.depends_on).toEqual({
      migrate: { condition: 'service_completed_successfully' },
      cache: { condition: 'service_healthy' },
      routing: { condition: 'service_started' },
    });
    expect(s.worker!.depends_on).toEqual({ migrate: { condition: 'service_completed_successfully' }, cache: { condition: 'service_healthy' } });
    expect(s.migrate!.command).toEqual(['node', 'services/api/dist/src/db/migrate.js']);
    expect(s.worker!.command).toEqual(['node', 'services/api/dist/src/worker.js']);
    expect(s.api!.command).toBeUndefined(); // the image's CMD: server.js
  });

  it('only the API is published, on loopback unless told otherwise; routing is the pinned Valhalla serving the built tiles', () => {
    expect(s.api!.ports).toEqual(['${API_BIND:-127.0.0.1}:${API_PORT:-8080}:8080']);
    for (const name of ['routing', 'worker', 'db', 'cache', 'migrate']) expect(s[name]!.ports, name).toBeUndefined();
    expect(s.routing!.image).toBe(`\${VALHALLA_IMAGE:-${VALHALLA_DIGEST}}`);
    expect(s.routing!.volumes).toEqual(['../services/routing/valhalla_tiles:/custom_files']);
    expect(s.routing!.environment).toMatchObject({ use_tiles_ignore_pbf: 'True', force_rebuild: 'False' }); // never rebuilds on start
    expect(s.routing!.healthcheck!.test).toEqual(['CMD-SHELL', 'curl -fsS http://localhost:8002/status || exit 1']);
  });
});

describe('pilot and prod are fully separate — and otherwise identical', () => {
  it('prod = pilot with its own project name, env file and environment: no shared volume, key or budget', () => {
    const swap = (text: string) =>
      text.replaceAll('drayvision-prod', 'drayvision-pilot').replaceAll('.env.prod', '.env.pilot').replaceAll('DRAYVISION_ENV: prod', 'DRAYVISION_ENV: pilot');
    const pilot = compose('infra/docker-compose.pilot.yml');
    const prod = parse(swap(read('infra/docker-compose.prod.yml')), { merge: true }) as Compose;
    expect(prod).toEqual(pilot);
    // Named volumes are per compose project: drayvision-pilot_db-data ≠ drayvision-prod_db-data.
    expect(compose('infra/docker-compose.prod.yml').name).not.toBe(pilot.name);
  });

  it('separate budgets: prod refuses to load without its own; it never inherits the pilot budget', () => {
    expect(loadConfig('pilot').budgets.monthlyUsd.total).toBe(2_500);
    expect(() => loadConfig('prod')).toThrow(/prod needs its own monthly budget/);
  });

  it.each(['pilot', 'prod'] as const)('infra/env/%s.env.example names every required variable, says whose keys they are, and holds no secret', (env) => {
    const text = read(`infra/env/${env}.env.example`);
    const vars = new Map(
      text
        .split('\n')
        .filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as const),
    );
    expect(vars.get('DRAYVISION_KEYS_ENV')).toBe(env);
    const config = loadConfig(env, env === 'prod' ? { budgets: { monthlyUsd: { total: 1 } } } : {});
    const setByCompose = new Set(['DATABASE_URL', 'REDIS_URL', 'VALHALLA_URL']);
    for (const k of config.requiredEnv) if (!setByCompose.has(k)) expect(vars.has(k), k).toBe(true);
    for (const k of ['MAPTILER_KEY', 'OPS_TOKEN', 'ALERT_WEBHOOK_URL', 'POSTGRES_PASSWORD']) expect(vars.has(k), k).toBe(true);
    // Only placeholders: every key and password is blank in the committed example.
    const nonBlank = [...vars].filter(([, v]) => v !== '').map(([k]) => k);
    expect(nonBlank.sort()).toEqual(['API_BIND', 'API_PORT', 'DRAYVISION_KEYS_ENV', 'POSTGRES_DB', 'POSTGRES_USER', 'TILE_DELIVERY', 'TILE_SOURCE']);
  });
});

describe('the API image', () => {
  const dockerfile = read('services/api/Dockerfile');

  it('ships pg_dump / pg_restore for the worker (the build fails if they are missing) and a writable backups dir', () => {
    expect(dockerfile).toMatch(/RUN apk add --no-cache postgresql16-client \\\n && pg_dump --version && pg_restore --version/);
    expect(dockerfile).toMatch(/mkdir -p [^\n]*var\/backups[^\n]*&& chown -R node:node var/);
  });

  it('pins an Alpine release, and its pg_dump / pg_restore are the database server major', () => {
    // A floating node:22-alpine moved to an Alpine without postgresql16-client (Dec 2026), and a
    // newer pg_restore fails the restore drill against an older server (transaction_timeout).
    const base = /^ARG NODE_IMAGE=(node:\d+-alpine3\.\d+)$/m.exec(dockerfile)?.[1];
    expect(base, 'the base image names its Alpine release').toBeDefined();
    expect(dockerfile.match(/^FROM .*$/gm)).toEqual(['FROM ${NODE_IMAGE} AS build', 'FROM ${NODE_IMAGE}']);
    const client = /apk add --no-cache postgresql(\d+)-client/.exec(dockerfile)?.[1];
    for (const f of ['infra/docker-compose.yml', 'infra/docker-compose.pilot.yml', 'infra/docker-compose.prod.yml']) {
      expect(compose(f).services.db!.image, f).toBe(`postgis/postgis:${client}-3.5-alpine`);
    }
  });

  it('is healthy only when ready (/ready: the startup sequence passed)', () => {
    expect(dockerfile).toMatch(/HEALTHCHECK [^\n]*\n\s+CMD \["node", "-e", "fetch\('http:\/\/127\.0\.0\.1:8080\/ready'\)/);
  });

  it('the dev stack, the tile builder and both live stacks use the same pinned Valhalla', () => {
    expect(read('services/routing/docker-compose.valhalla.yml')).toContain(VALHALLA_DIGEST);
    expect(read('services/routing/build-tiles.sh')).toContain(VALHALLA_DIGEST);
  });
});

describe('the dev stack (Makefile)', () => {
  const make = read('Makefile');
  const recipe = (target: string): string => new RegExp(`^${target}:[^\\n]*\\n((?:\\t[^\\n]*\\n)+)`, 'm').exec(make)?.[1] ?? '';

  it("`make up` doesn't wait on the API: dev isn't ready (so not healthy) until a routing graph is served", () => {
    expect(recipe('up')).toContain('$(COMPOSE) up -d --build');
    expect(recipe('up')).not.toContain('--wait');
  });

  it('`make up-routing` restarts the API on the graph just built (read once, at startup) and waits until it is ready', () => {
    expect(recipe('up-routing')).toContain('test -f services/routing/data-version.json');
    expect(recipe('up-routing')).toContain('$(COMPOSE) --profile routing up -d --wait valhalla');
    expect(recipe('up-routing')).toContain('$(COMPOSE) up -d --force-recreate --wait api worker');
  });
});
