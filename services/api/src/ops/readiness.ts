import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { keysEnvironmentProblem, missingRequiredEnv } from '../../config/index.js';
import type { AppContext } from '../context.js';
import { fromRoot } from '../paths.js';
import { getRights, RIGHTS_REGISTRY_VERSION, validateRightsRegistry } from '../rights/registry.js';
import { safetySelfCheck } from '../safety/selfCheck.js';
import type { Alerter } from './alerts.js';

/**
 * The startup sequence (Phase 13), run on every start and re-run every
 * `ops.readiness.checkIntervalSeconds`, in this order, stopping at the first failure:
 *
 *   CONFIG → KEYS → DB → ROUTING → RIGHTS → SAFETY → serve
 *
 *  - CONFIG: the environment's config loaded and validated.
 *  - KEYS: every required key present, and the keys belong to this environment.
 *  - DB: reachable, every migration applied, the shared meter's month loaded (budgets enforced
 *    on the real spend from the first request).
 *  - ROUTING: the engine answers AND serves the graph version this process recorded — the dated
 *    extract in data-version.json, the engine version it was built for, the same tile set
 *    throughout. Anything else is an unknown data version.
 *  - RIGHTS: the rights registry and camera registry loaded and consistent.
 *  - SAFETY: the safety validator rejects a synthetic unsafe route and passes a clear one.
 *
 * Until every step passes the API serves nothing but /health, /ready and ops endpoints. A failure
 * after that makes the API not-ready again (and alerts): no route is served — not even a cached
 * one — until it recovers. Other endpoints keep working as far as their own dependencies allow.
 */
export type ReadinessStepName = 'CONFIG' | 'KEYS' | 'DB' | 'ROUTING' | 'RIGHTS' | 'SAFETY';
export const READINESS_ORDER: readonly ReadinessStepName[] = ['CONFIG', 'KEYS', 'DB', 'ROUTING', 'RIGHTS', 'SAFETY'];

export interface ReadinessStep {
  step: ReadinessStepName;
  status: 'OK' | 'FAILED' | 'NOT_CHECKED';
  detail: string;
}

export interface ReadinessState {
  ready: boolean;
  checked_at: string | null;
  /** When the API last became ready. */
  ready_since: string | null;
  failed: ReadinessStepName | null;
  reason: string | null;
  steps: ReadinessStep[];
}

export type ReadinessCheck = () => Promise<{ ok: boolean; detail: string }>;

const notChecked = (reason: string): ReadinessStep[] => READINESS_ORDER.map((step) => ({ step, status: 'NOT_CHECKED', detail: reason }));

export class Readiness {
  private state: ReadinessState;
  private everReady = false;
  private checking: Promise<ReadinessState> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /**
   * The outage in progress (the failed step and when it started). Its alerts are keyed by it: a
   * long outage re-alerts once per repeat window, and every NEW outage alerts — even one right
   * after a recovery.
   */
  private outage: { step: ReadinessStepName; since: string; alerted: boolean } | null = null;
  private readonly startedAt: number;
  private running = false;

  constructor(
    private readonly deps: {
      checks: Record<ReadinessStepName, ReadinessCheck>;
      alerter: Alerter | null;
      now: () => Date;
      /**
       * Before the API has EVER been ready, a DB or ROUTING failure younger than this is a
       * dependency still starting (Valhalla loading its tiles): /ready says not-ready at once, the
       * alert waits until the grace is over. Config, keys, rights and safety alert at once; after
       * the first ready, every failure alerts at once. 0 = no grace.
       */
      startupGraceSeconds?: number;
    },
    initial?: ReadinessState,
  ) {
    this.state = initial ?? { ready: false, checked_at: null, ready_since: null, failed: null, reason: 'startup checks have not run yet', steps: notChecked('startup checks have not run yet') };
    this.everReady = this.state.ready;
    this.startedAt = deps.now().getTime();
  }

  /** Tests: an API that has already passed its startup checks. */
  static alreadyReady(now: Date): Readiness {
    const at = now.toISOString();
    const steps: ReadinessStep[] = READINESS_ORDER.map((step) => ({ step, status: 'OK', detail: 'assumed ready (test context)' }));
    const pass: ReadinessCheck = async () => ({ ok: true, detail: 'assumed ready (test context)' });
    const checks = Object.fromEntries(READINESS_ORDER.map((s) => [s, pass])) as Record<ReadinessStepName, ReadinessCheck>;
    return new Readiness({ checks, alerter: null, now: () => now }, { ready: true, checked_at: at, ready_since: at, failed: null, reason: null, steps });
  }

  isReady(): boolean {
    return this.state.ready;
  }

  /** Has the API ever passed every startup check (i.e. started serving)? */
  hasBeenReady(): boolean {
    return this.everReady;
  }

  current(): ReadinessState {
    return { ...this.state, steps: this.state.steps.map((s) => ({ ...s })) };
  }

  /** Run the sequence (concurrent callers share one run). */
  check(): Promise<ReadinessState> {
    if (!this.checking) this.checking = this.run().finally(() => (this.checking = null));
    return this.checking;
  }

  /** Something failed that readiness covers (the routing engine didn't answer): re-check now. */
  recheckSoon(): void {
    void this.check();
  }

  private async run(): Promise<ReadinessState> {
    const steps: ReadinessStep[] = [];
    let failed: ReadinessStepName | null = null;
    let reason: string | null = null;
    for (const step of READINESS_ORDER) {
      if (failed) {
        steps.push({ step, status: 'NOT_CHECKED', detail: `not checked: ${failed} failed` });
        continue;
      }
      let r: { ok: boolean; detail: string };
      try {
        r = await this.deps.checks[step]();
      } catch (e) {
        r = { ok: false, detail: `check threw: ${e instanceof Error ? e.message : String(e)}` };
      }
      steps.push({ step, status: r.ok ? 'OK' : 'FAILED', detail: r.detail });
      if (!r.ok) {
        failed = step;
        reason = `${step}: ${r.detail}`;
      }
    }
    const now = this.deps.now().toISOString();
    const ready = failed === null;
    const wasReady = this.state.ready;
    this.state = { ready, checked_at: now, ready_since: ready ? (wasReady ? this.state.ready_since : now) : null, failed, reason, steps };
    if (ready) this.everReady = true;
    await this.alert(ready, failed, reason, now);
    return this.current();
  }

  private async alert(ready: boolean, failed: ReadinessStepName | null, reason: string | null, now: string): Promise<void> {
    const a = this.deps.alerter;
    if (!ready) {
      if (!this.outage || this.outage.step !== failed) this.outage = { step: failed!, since: now, alerted: false };
      if (!a || this.inStartupGrace(failed!, now)) return;
      this.outage.alerted = true;
      const key = `${this.outage.step}:${this.outage.since}`;
      if (failed === 'SAFETY') {
        await a.raise({ kind: 'SAFETY_VALIDATION_OUTAGE', key, summary: `Safety self-check failed — routes are not served. ${reason}`, details: { reason, since: this.outage.since } });
      }
      await a.raise({ kind: 'NOT_READY', key, summary: `API not ready (${reason}); no routes are served until it recovers.`, details: { failed, reason, since: this.outage.since, steps: this.state.steps } });
    } else if (this.outage) {
      const { step, since, alerted } = this.outage;
      this.outage = null;
      // An outage nobody was told about (a dependency that finished starting) needs no all-clear.
      if (a && alerted) await a.raise({ kind: 'READY', key: `${step}:${since}`, summary: `API ready again (${step} recovered; not ready since ${since}).`, details: { recovered: step, since } });
    }
  }

  private inStartupGrace(step: ReadinessStepName, now: string): boolean {
    const graceMs = (this.deps.startupGraceSeconds ?? 0) * 1000;
    return graceMs > 0 && !this.everReady && STARTING_DEPENDENCIES.has(step) && Date.parse(now) - this.startedAt < graceMs;
  }

  /**
   * Run now, then every `intervalSeconds` (unref'd). Until the API has first been ready it
   * re-checks every few seconds, so it starts serving as soon as its dependencies are up.
   */
  start(intervalSeconds: number): void {
    if (this.running) return;
    this.running = true;
    const next = (): void => {
      if (!this.running) return;
      const seconds = this.everReady ? intervalSeconds : Math.min(intervalSeconds, STARTUP_RECHECK_SECONDS);
      this.timer = setTimeout(() => void this.check().then(next, next), seconds * 1000);
      this.timer.unref();
    };
    void this.check().then(next, next);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** Steps that can fail at startup only because a dependency hasn't finished starting. */
const STARTING_DEPENDENCIES: ReadonlySet<ReadinessStepName> = new Set(['DB', 'ROUTING']);
const STARTUP_RECHECK_SECONDS = 2;

/** The newest migration in services/api/migrations (what the database must have applied). */
export function latestMigration(dir = fromRoot('services/api/migrations')): string | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  return files.length > 0 ? files[files.length - 1]!.replace(/\.sql$/, '') : null;
}

export function fileSha256(path: string): string | null {
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
}

/** The real checks, against a built context. */
export function contextChecks(ctx: AppContext, opts: { expectedMigration?: string | null } = {}): Record<ReadinessStepName, ReadinessCheck> {
  const { config } = ctx;
  const env = config.environment;
  const devLike = env === 'dev' || env === 'test';
  const expectedMigration = opts.expectedMigration === undefined ? latestMigration() : opts.expectedMigration;
  const versionFile = fromRoot(config.paths.routingDataVersionFile);
  let tileset: number | undefined;

  return {
    CONFIG: async () => ({ ok: true, detail: `config for "${env}" loaded and validated` }),

    KEYS: async () => {
      const missing = missingRequiredEnv(config, ctx.env);
      if (missing.length > 0) return { ok: false, detail: `missing: ${missing.join(', ')}` };
      const wrong = keysEnvironmentProblem(config, ctx.env);
      if (wrong) return { ok: false, detail: wrong };
      return { ok: true, detail: `${config.requiredEnv.length} required variable(s) present${config.requiredEnv.includes('DRAYVISION_KEYS_ENV') ? `; keys are ${env} keys` : ''}` };
    },

    DB: async () => {
      if (!ctx.external.db) {
        return devLike ? { ok: true, detail: 'no database configured (in-memory stores: dev / test only)' } : { ok: false, detail: `${env} needs a database (DATABASE_URL)` };
      }
      if (!(await ctx.repo.ping())) return { ok: false, detail: 'database not reachable' };
      const applied = await ctx.repo.schemaVersion();
      if (expectedMigration && applied !== expectedMigration) return { ok: false, detail: `database schema is at ${applied ?? 'nothing'}, expected ${expectedMigration} (run the migrations)` };
      await ctx.meter.sync();
      const sync = ctx.meter.snapshot().sync;
      if (!sync.ok) return { ok: false, detail: `shared meter unavailable: ${sync.error}` };
      return { ok: true, detail: `reachable; schema ${applied}; meter month loaded` };
    },

    ROUTING: async () => {
      const routing = ctx.providers.routing;
      if (routing.name === 'mock') return devLike ? { ok: true, detail: 'mock routing engine (dev / test only)' } : { ok: false, detail: `the mock routing engine is not allowed in ${env}` };
      const recorded = ctx.data.routingGraphVersion;
      if (recorded === 'not-built') {
        // The graph version is read once, at startup: a graph built since then needs a restart.
        return existsSync(versionFile)
          ? { ok: false, detail: `a routing graph was built after this process started (${config.paths.routingDataVersionFile} is there now): restart the API to load it` }
          : { ok: false, detail: `no routing graph recorded (${config.paths.routingDataVersionFile} missing): unknown data version` };
      }
      if (ctx.data.routingDataVersionSha256 !== null && fileSha256(versionFile) !== ctx.data.routingDataVersionSha256) {
        return { ok: false, detail: `${config.paths.routingDataVersionFile} changed since this process started (graph rebuilt?): restart the API to load the new data version` };
      }
      const s = await routing.status();
      if (!s.up) return { ok: false, detail: `routing engine not responding (expected graph ${recorded})` };
      const built = ctx.data.routingEngineVersion;
      if (s.engineVersion && built && s.engineVersion !== built) {
        return { ok: false, detail: `routing engine is ${s.engineVersion} but graph ${recorded} was built for ${built}: unknown data version` };
      }
      if (typeof s.tilesetLastModified === 'number') {
        if (tileset === undefined) tileset = s.tilesetLastModified;
        else if (s.tilesetLastModified !== tileset) {
          return { ok: false, detail: `routing engine is serving a different tile set than at startup (tileset_last_modified ${tileset} → ${s.tilesetLastModified}): unknown data version — restart the API once ${config.paths.routingDataVersionFile} matches` };
        }
      }
      return { ok: true, detail: `${routing.engine} up; graph ${recorded} (${ctx.data.routingRegion})` };
    },

    RIGHTS: async () => {
      const problems = validateRightsRegistry();
      for (const f of config.traffic.feeds) if (f.enabled && !getRights(f.rightsId)) problems.push(`traffic feed "${f.id}" names unknown rights entry "${f.rightsId}"`);
      if (!ctx.cameras.registryVersion) problems.push('camera rights registry not loaded');
      if (problems.length > 0) return { ok: false, detail: problems.join('; ') };
      return { ok: true, detail: `rights registry ${RIGHTS_REGISTRY_VERSION}; camera registry ${ctx.cameras.registryVersion}` };
    },

    SAFETY: async () => {
      const problem = safetySelfCheck(ctx.data.restrictions.current, config.safety, ctx.now());
      return problem ? { ok: false, detail: problem } : { ok: true, detail: `validator self-check passed; restrictions ${ctx.data.restrictions.current.version}` };
    },
  };
}
