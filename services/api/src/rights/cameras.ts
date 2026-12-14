import { readFileSync } from 'node:fs';
import { CameraKindSchema, CameraRightsStatusSchema, LngLatSchema } from '@drayvision/shared';
import { z } from 'zod';
import { fromRoot } from '../paths.js';
import { getRights } from './registry.js';

/**
 * Camera rights registry (Phase 8). RIGHTS FIRST, CAMERAS SECOND: a camera exists for DrayVision
 * only if it is registered here, with how it may be shown and the evidence for that:
 *
 *   { camera_id, source, location, rights_status: AUTHORIZED_EMBED | LINK_ONLY | DO_NOT_USE,
 *     rights_evidence (who authorized it / terms URL), recorded_at, refresh_interval_s, … }
 *
 * The registry lives in data/cameras/*.json (reviewed like code) and docs/RIGHTS.md is generated
 * from it (`npm run rights:doc`; a test fails on drift). `decideCamera` below is THE gate: every
 * camera endpoint asks it, a camera it doesn't know cannot be served, and only it can produce the
 * `AuthorizedEmbedCamera` that the image fetcher requires — there is no code path from a raw id
 * (or a source's own inventory) to an upstream image.
 */

/** The production registry: what pilot / prod load and what docs/RIGHTS.md is generated from. */
export const PRODUCTION_CAMERA_REGISTRY_FILES: readonly string[] = ['data/cameras/registry.json'];

/** A calendar date (YYYY-MM-DD) or a full timestamp. */
const RecordedAtSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export const CameraSourceEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    /** Who operates the cameras (a camera may override). */
    operator: z.string().min(1),
    attribution: z.string().min(1),
    /** The source's public camera site, if it has one (each camera also has its own page). */
    official_site_url: z.string().url().nullable(),
    /** Status a newly registered camera from this source starts with. */
    default_rights_status: CameraRightsStatusSchema,
    /** What the source's terms say about showing its images, and so why the default (→ docs/RIGHTS.md). */
    posture: z.string().min(1),
    terms_url: z.string().url().nullable(),
    /** Data-source rights entry (rights/registry.ts) for this source, if any; "prohibited" there hides every camera. */
    rights_id: z.string().min(1).nullable(),
    /** Where the camera list comes from and how cameras get registered. */
    inventory: z.string().min(1),
    /** The fastest the source refreshes an image (s): no camera may be fetched more often. */
    min_refresh_interval_s: z.number().int().positive(),
    /** The source's published request limit for images, if any — enforced across all its cameras. */
    rate_limit: z.object({ calls: z.number().int().positive(), per_seconds: z.number().int().positive() }).strict().nullable(),
    /** Development fixture (generated images, fake cameras): refused outside dev/test. */
    mock: z.boolean().default(false),
  })
  .strict();
export type CameraSourceEntry = z.infer<typeof CameraSourceEntrySchema>;

export const CameraRightsEvidenceSchema = z
  .object({
    /** Person / office that authorized embedding (AUTHORIZED_EMBED: required). */
    authorized_by: z.string().min(1).nullable(),
    /** The governing terms. */
    terms_url: z.string().url().nullable(),
    /** Written agreement / email reference, when the authorization isn't a public page. */
    agreement_ref: z.string().min(1).nullable(),
    /** What was checked and what it says — always. */
    note: z.string().min(1),
  })
  .strict();

export const CameraRegistryEntrySchema = z
  .object({
    /** `<source id>:<the source's camera id>`. */
    camera_id: z.string().regex(/^[a-z0-9-]+:[A-Za-z0-9._~-]{1,100}$/),
    source: z.string().min(1),
    name: z.string().min(1),
    kind: CameraKindSchema,
    location: LngLatSchema,
    roadway: z.string().min(1).nullable(),
    /** As the source states it, e.g. "Eastbound". */
    direction: z.string().min(1).nullable(),
    heading_deg: z.number().min(0).max(360).nullable(),
    /** Overrides the source's operator / attribution for this camera (port cameras: required in practice). */
    operator: z.string().min(1).nullable(),
    attribution: z.string().min(1).nullable(),
    rights_status: CameraRightsStatusSchema,
    rights_evidence: CameraRightsEvidenceSchema,
    recorded_at: RecordedAtSchema,
    recorded_by: z.string().min(1),
    /** How often the source produces a new image (s). Our server fetches it at most this often. */
    refresh_interval_s: z.number().int().positive(),
    /** The official page for this camera: the link-out target (LINK_ONLY: required). */
    official_page_url: z.string().url().nullable(),
    /** AUTHORIZED_EMBED only — how OUR SERVER fetches the still. Never sent to a device. */
    image: z
      .object({ adapter: z.string().regex(/^[a-z0-9-]+$/), url: z.string().url().nullable() })
      .strict()
      .nullable(),
  })
  .strict();
export type CameraRegistryEntry = z.infer<typeof CameraRegistryEntrySchema>;

export const CameraRegistryFileSchema = z
  .object({
    version: z.string().min(1),
    sources: z.array(CameraSourceEntrySchema),
    cameras: z.array(CameraRegistryEntrySchema),
  })
  .strict();
export type CameraRegistryFile = z.infer<typeof CameraRegistryFileSchema>;

declare const embedAuthorized: unique symbol;
/** A registered camera that `decideCamera` found authorized for embedding. Only it creates these. */
export type AuthorizedEmbedCamera = CameraRegistryEntry & {
  readonly image: NonNullable<CameraRegistryEntry['image']>;
  readonly [embedAuthorized]: true;
};

export interface RegistryRules {
  environment: string;
  /** Floor on every camera's refresh interval (config cameras.minRefreshIntervalSeconds). */
  minRefreshIntervalSeconds: number;
}

const DEV_ENVIRONMENTS = new Set(['dev', 'test']);

/** Every way a registry can be wrong. Empty = valid. Pure, so tests and CI can call it. */
export function registryProblems(files: ReadonlyArray<{ path: string; data: CameraRegistryFile }>, rules: RegistryRules): string[] {
  const problems: string[] = [];
  const sources = new Map<string, CameraSourceEntry>();
  const ids = new Set<string>();
  for (const { path, data } of files) {
    for (const s of data.sources) {
      if (sources.has(s.id)) problems.push(`${path}: source "${s.id}" is defined twice`);
      sources.set(s.id, s);
      if (s.mock && !DEV_ENVIRONMENTS.has(rules.environment)) problems.push(`${path}: mock source "${s.id}" may not be loaded in ${rules.environment}`);
      if (s.rights_id && !getRights(s.rights_id)) problems.push(`${path}: source "${s.id}" names unknown rights entry "${s.rights_id}"`);
    }
  }
  for (const { path, data } of files) {
    for (const c of data.cameras) {
      const at = `${path}: camera "${c.camera_id}"`;
      if (ids.has(c.camera_id)) problems.push(`${at} is registered twice`);
      ids.add(c.camera_id);
      const src = sources.get(c.source);
      if (!src) {
        problems.push(`${at} names unknown source "${c.source}"`);
        continue;
      }
      if (!c.camera_id.startsWith(`${c.source}:`)) problems.push(`${at} must be "<source>:<id>" (source "${c.source}")`);
      const floor = Math.max(rules.minRefreshIntervalSeconds, src.min_refresh_interval_s);
      if (c.refresh_interval_s < floor) problems.push(`${at}: refresh_interval_s ${c.refresh_interval_s} is below the floor of ${floor} s`);
      const ev = c.rights_evidence;
      switch (c.rights_status) {
        case 'AUTHORIZED_EMBED':
          if (!ev.authorized_by) problems.push(`${at}: AUTHORIZED_EMBED needs rights_evidence.authorized_by`);
          if (!ev.terms_url && !ev.agreement_ref) problems.push(`${at}: AUTHORIZED_EMBED needs rights_evidence.terms_url or agreement_ref`);
          if (!c.image) problems.push(`${at}: AUTHORIZED_EMBED needs an image source`);
          else if (c.image.adapter === 'mock') {
            if (!src.mock) problems.push(`${at}: the mock image adapter is only for mock sources`);
          } else if (!c.image.url?.startsWith('https://')) problems.push(`${at}: image.url must be an https URL`);
          break;
        case 'LINK_ONLY':
          if (!c.official_page_url) problems.push(`${at}: LINK_ONLY needs official_page_url (the link-out IS the feature)`);
          if (c.image) problems.push(`${at}: LINK_ONLY must not have an image source — we never fetch what we may not show`);
          break;
        case 'DO_NOT_USE':
          if (c.image) problems.push(`${at}: DO_NOT_USE must not have an image source`);
          break;
      }
    }
  }
  return problems;
}

export class CameraRegistryError extends Error {}

/** The loaded, validated registry (one or more files merged). Immutable. */
export class CameraRegistry {
  readonly version: string;
  readonly sources: ReadonlyMap<string, CameraSourceEntry>;
  readonly entries: readonly CameraRegistryEntry[];
  private readonly byId: ReadonlyMap<string, CameraRegistryEntry>;

  constructor(files: ReadonlyArray<{ path: string; data: CameraRegistryFile }>, rules: RegistryRules) {
    const problems = registryProblems(files, rules);
    if (problems.length > 0) throw new CameraRegistryError(`Camera rights registry is invalid:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.version = files.map((f) => f.data.version).join('+') || 'empty';
    this.sources = new Map(files.flatMap((f) => f.data.sources.map((s) => [s.id, s] as const)));
    this.entries = files.flatMap((f) => f.data.cameras);
    this.byId = new Map(this.entries.map((c) => [c.camera_id, c] as const));
  }

  get(cameraId: string): CameraRegistryEntry | undefined {
    return this.byId.get(cameraId);
  }
}

/** Read + validate registry files (paths relative to the repo root). Invalid → throws, so the API won't boot. */
export function loadCameraRegistry(paths: readonly string[], rules: RegistryRules): CameraRegistry {
  const files = paths.map((path) => {
    const raw: unknown = JSON.parse(readFileSync(fromRoot(path), 'utf8'));
    const parsed = CameraRegistryFileSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 20).map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new CameraRegistryError(`Invalid camera registry file ${path}:\n${issues}`);
    }
    return { path, data: parsed.data };
  });
  return new CameraRegistry(files, rules);
}

export type CameraDecision =
  | { kind: 'NOT_REGISTERED'; reason: string }
  | { kind: 'DO_NOT_USE'; reason: string; entry: CameraRegistryEntry }
  | { kind: 'LINK_ONLY'; entry: CameraRegistryEntry; source: CameraSourceEntry }
  | { kind: 'EMBED'; entry: AuthorizedEmbedCamera; source: CameraSourceEntry };

export interface CameraPolicy {
  /** Sources switched off right now by ops (config cameras.disabledSources). */
  disabledSources: readonly string[];
  /**
   * Phase 14: cameras limited to audited authorized feeds — false = this AUTHORIZED_EMBED camera
   * has no audit matching its current rights evidence (data/rollout/camera-audit.json). Absent = no
   * audit required.
   */
  embedAudited?: (entry: CameraRegistryEntry) => boolean;
}

/**
 * THE camera gate. Unregistered → not served. DO_NOT_USE, a source ops switched off, or a source
 * whose data-rights entry is "prohibited" → not served. LINK_ONLY → link-out only. Only a
 * registered AUTHORIZED_EMBED camera (with evidence, checked at load) may have its image fetched.
 */
export function decideCamera(registry: CameraRegistry, cameraId: string, policy: CameraPolicy): CameraDecision {
  const entry = registry.get(cameraId);
  if (!entry) return { kind: 'NOT_REGISTERED', reason: `camera "${cameraId}" is not in the camera rights registry` };
  if (entry.rights_status === 'DO_NOT_USE') return { kind: 'DO_NOT_USE', reason: `camera "${cameraId}" is registered DO_NOT_USE: ${entry.rights_evidence.note}`, entry };
  const source = registry.sources.get(entry.source)!; // validated at load
  if (policy.disabledSources.includes(source.id)) return { kind: 'DO_NOT_USE', reason: `source "${source.id}" is switched off (cameras.disabledSources)`, entry };
  if (source.rights_id && getRights(source.rights_id)?.status === 'prohibited') {
    return { kind: 'DO_NOT_USE', reason: `source "${source.id}" is prohibited in the rights registry (${source.rights_id})`, entry };
  }
  if (entry.rights_status === 'LINK_ONLY') return { kind: 'LINK_ONLY', entry, source };
  if (policy.embedAudited && !policy.embedAudited(entry)) {
    // Authorized on paper but not (or no longer) audited: link out, never embed. Without an
    // official page there is nothing to link to, so it isn't shown at all.
    if (entry.official_page_url) return { kind: 'LINK_ONLY', entry, source };
    return { kind: 'DO_NOT_USE', reason: `camera "${cameraId}" is AUTHORIZED_EMBED but not audited (data/rollout/camera-audit.json) and has no official page to link to`, entry };
  }
  return { kind: 'EMBED', entry: entry as AuthorizedEmbedCamera, source };
}

/** Every camera the registry lets us show right now (LINK_ONLY or EMBED). */
export function servableCameras(registry: CameraRegistry, policy: CameraPolicy): Array<Extract<CameraDecision, { kind: 'LINK_ONLY' | 'EMBED' }>> {
  const out: Array<Extract<CameraDecision, { kind: 'LINK_ONLY' | 'EMBED' }>> = [];
  for (const c of registry.entries) {
    const d = decideCamera(registry, c.camera_id, policy);
    if (d.kind === 'LINK_ONLY' || d.kind === 'EMBED') out.push(d);
  }
  return out;
}
