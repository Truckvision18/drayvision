import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/index.js';
import { fromRoot } from '../src/paths.js';
import { loadRestrictionDatasets } from '../src/safety/dataset.js';
import { GoldenCorpusSchema, runGeometryCases } from '../src/safety/golden.js';

/**
 * Golden-route regression corpus (Phase 5). Runs the hand-built pilot-region cases in
 * data/test-routes against the restriction dataset the API serves. Must pass 100% — CI runs it
 * on every change to the safety layer, the restriction data / pipeline or the routing config,
 * and a failure blocks release.
 */
const safety = loadConfig('test', {}, {}).safety;
const corpus = GoldenCorpusSchema.parse(JSON.parse(readFileSync(fromRoot('data/test-routes/corpus.json'), 'utf8')));
const dataset = loadRestrictionDatasets(fromRoot('data/restrictions'), safety).current;
const results = runGeometryCases(corpus, dataset, safety, new Date('2026-11-30T12:00:00Z'));

describe(`golden corpus ${corpus.corpus_version} vs restrictions ${dataset.version}`, () => {
  it('covers must-pass, must-reject and taller-rejects/standard-passes cases', () => {
    const geometry = corpus.cases.filter((c) => c.kind === 'geometry');
    const statuses = (p: string) => geometry.flatMap((c) => (c.kind === 'geometry' ? c.expect.filter((e) => e.profile === p).map((e) => e.status) : []));
    expect(statuses('tall-40ft-container-rig')).toEqual(expect.arrayContaining(['PASS', 'REJECT']));
    const differential = geometry.filter(
      (c) => c.kind === 'geometry' && c.expect.some((e) => e.status === 'REJECT') && c.expect.some((e) => e.status === 'PASS'),
    );
    expect(differential.length).toBeGreaterThanOrEqual(2);
  });

  it.each(results.map((r) => [`${r.case_id} [${r.profile}] → ${r.expected}`, r] as const))('%s', (_label, r) => {
    expect(r.problems).toEqual([]);
  });

  it('passes 100%', () => {
    const failed = results.filter((r) => !r.passed);
    expect(`${results.length - failed.length}/${results.length} passed`).toBe(`${results.length}/${results.length} passed`);
  });
});
