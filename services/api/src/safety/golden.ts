import {
  CompleteTruckProfileSchema,
  LineCoordinatesSchema,
  LngLatSchema,
  SafetyStatusSchema,
  type LineCoordinates,
  type SafetyResult,
  type SafetyStatus,
} from '@drayvision/shared';
import { z } from 'zod';
import type { AppConfig } from '../../config/index.js';
import type { ActiveDataset } from './dataset.js';
import type { TruckDims } from './judge.js';
import { validateRoute } from './validate.js';

/**
 * Golden-route regression corpus (data/test-routes) — Phase 5, gated in CI.
 *
 * Hand-built cases in the pilot region with KNOWN CORRECT outcomes, each grounded in a named
 * record of the restriction dataset (evidence) and pinned to complete truck profiles:
 *  - geometry cases: a fixed route geometry → the safety layer must give the expected status
 *    for each profile (runs everywhere, no engine needed);
 *  - od cases: origin → destination through the routing engine + safety layer → every route
 *    offered must avoid the named hazards (runs where the NY/NJ engine is available).
 * A failing case blocks release: it is a regression, not a warning.
 */
export const GoldenProfileSchema = CompleteTruckProfileSchema.pick({ height_m: true, weight_kg: true, length_m: true, width_m: true, axle_count: true, hazmat: true });

const ExpectationSchema = z.object({
  profile: z.string().min(1),
  /** NOT_REJECT = PASS or PASS_WITH_WARNINGS. */
  status: z.union([SafetyStatusSchema, z.literal('NOT_REJECT')]),
  /** Hazard ids that must be judged CRITICAL on this route for this profile. */
  critical: z.array(z.string()).default([]),
  /** Hazard ids that must NOT be CRITICAL for this profile (e.g. the standard truck fits). */
  not_critical: z.array(z.string()).default([]),
});

const ProvenanceSchema = z.object({
  added_by: z.string().min(1),
  added_at: z.iso.date(),
  reason: z.string().min(1),
  /** What in the source data makes the outcome correct (record ids, source items, values). */
  evidence: z.string().min(1),
});

export const GoldenCaseSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('geometry'),
    id: z.string().min(1),
    description: z.string().min(1),
    geometry: LineCoordinatesSchema.min(2),
    expect: z.array(ExpectationSchema).min(1),
    provenance: ProvenanceSchema,
  }),
  z.object({
    kind: z.literal('od'),
    id: z.string().min(1),
    description: z.string().min(1),
    origin: LngLatSchema,
    destination: LngLatSchema,
    expect: z
      .array(
        z.object({
          profile: z.string().min(1),
          /** No route offered to this profile may be judged CRITICAL on these hazards (it must avoid them or be refused). */
          offered_routes_avoid: z.array(z.string()).min(1),
        }),
      )
      .min(1),
    provenance: ProvenanceSchema,
  }),
]);
export type GoldenCase = z.infer<typeof GoldenCaseSchema>;

export const GoldenCorpusSchema = z
  .object({
    corpus_version: z.string().min(1),
    region: z.string().min(1),
    /** Dataset version the cases were written against (cases name its record ids). */
    written_against: z.string().min(1),
    profiles: z.record(z.string(), GoldenProfileSchema),
    cases: z.array(GoldenCaseSchema).min(1),
  })
  .superRefine((c, ctx) => {
    const ids = new Set<string>();
    for (const k of c.cases) {
      if (ids.has(k.id)) ctx.addIssue({ code: 'custom', message: `duplicate case id ${k.id}` });
      ids.add(k.id);
      for (const e of k.expect) if (!c.profiles[e.profile]) ctx.addIssue({ code: 'custom', message: `${k.id}: unknown profile ${e.profile}` });
    }
  });
export type GoldenCorpus = z.infer<typeof GoldenCorpusSchema>;

export interface GoldenResult {
  case_id: string;
  profile: string;
  passed: boolean;
  expected: string;
  actual: SafetyStatus;
  problems: string[];
}

export function judgeExpectation(e: z.infer<typeof ExpectationSchema>, r: SafetyResult): string[] {
  const problems: string[] = [];
  const ok = e.status === 'NOT_REJECT' ? r.status !== 'REJECT' : r.status === e.status;
  if (!ok) problems.push(`expected ${e.status}, got ${r.status} (${[...r.violations, ...r.warnings].map((f) => `${f.hazard_id}: ${f.reason}`).join('; ') || 'no findings'})`);
  const critical = new Set(r.hazards.filter((h) => h.verdict === 'CRITICAL').map((h) => h.hazard.id));
  for (const id of e.critical) if (!critical.has(id)) problems.push(`${id} should be CRITICAL${r.hazards.some((h) => h.hazard.id === id) ? '' : ' (not matched on the route — missing from the dataset?)'}`);
  for (const id of e.not_critical) if (critical.has(id)) problems.push(`${id} should not be CRITICAL`);
  return problems;
}

/** Run every geometry case against a dataset version. */
export function runGeometryCases(corpus: GoldenCorpus, dataset: ActiveDataset, safety: AppConfig['safety'], now: Date): GoldenResult[] {
  const out: GoldenResult[] = [];
  for (const c of corpus.cases) {
    if (c.kind !== 'geometry') continue;
    for (const e of c.expect) {
      const profile = corpus.profiles[e.profile]! as TruckDims;
      const r = validateRoute(c.geometry as LineCoordinates, profile, dataset, safety, now, `golden:${c.id}:${e.profile}`);
      const problems = judgeExpectation(e, r);
      out.push({ case_id: c.id, profile: e.profile, passed: problems.length === 0, expected: e.status, actual: r.status, problems });
    }
  }
  return out;
}
