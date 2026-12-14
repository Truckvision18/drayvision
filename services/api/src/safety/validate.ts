import { COVERAGE_NOTICE, type Hazard, type LineCoordinates, type SafetyFinding, type SafetyResult } from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';
import type { ActiveDataset } from './dataset.js';
import { judgeHazard, type TruckDims } from './judge.js';

const findingOf = (h: Hazard, reason: string): SafetyFinding => ({
  hazard_id: h.id,
  type: h.type,
  reason,
  source: {
    source_id: h.provenance.source_id,
    source_name: h.provenance.source_name,
    source_date: h.provenance.source_date,
    dataset_version: h.provenance.dataset_version,
    source_record_id: h.provenance.source_record_id,
  },
});

/**
 * validate(route, truck_profile) -> SafetyResult — the Phase 5 safety layer.
 *
 * Independent of the routing engine: every segment of the route is checked against the
 * restriction dataset (clearance vs height + margin, weight limits, truck prohibitions, hazmat).
 * Exactly three outcomes: PASS, PASS_WITH_WARNINGS, REJECT (any CRITICAL finding).
 *
 * A PASS means "no record in this dataset version affects this truck" — NOT "this road is safe":
 * absence of a record is not evidence of safety (result.notice says so on every result).
 */
export function validateRoute(
  geometry: LineCoordinates,
  profile: TruckDims,
  dataset: ActiveDataset,
  safety: AppConfig['safety'],
  now: Date,
  validationId: string,
): SafetyResult {
  const hazards: SafetyResult['hazards'] = [];
  const violations: SafetyFinding[] = [];
  const warnings: SafetyFinding[] = [];
  for (const m of dataset.index.match(geometry)) {
    const j = judgeHazard(m.hazard, profile, safety, now);
    hazards.push({ hazard: m.hazard, distance_along_route_m: m.alongM, verdict: j.verdict, reason: j.reason });
    if (j.verdict === 'CRITICAL') violations.push(findingOf(m.hazard, j.reason));
    if (j.verdict === 'WARNING') warnings.push(findingOf(m.hazard, j.reason));
  }
  return {
    status: violations.length > 0 ? 'REJECT' : warnings.length > 0 ? 'PASS_WITH_WARNINGS' : 'PASS',
    validation_id: validationId,
    hazards,
    violations,
    warnings,
    restrictions_version: dataset.version,
    notice: COVERAGE_NOTICE,
    validated_at: now.toISOString(),
  };
}

/** Do two results carry the same decision? (Replay check: status + findings, not timestamps.) */
export function sameDecision(a: SafetyResult, b: SafetyResult): boolean {
  const key = (r: SafetyResult) =>
    JSON.stringify({
      s: r.status,
      v: r.violations.map((f) => [f.hazard_id, f.reason]),
      w: r.warnings.map((f) => [f.hazard_id, f.reason]),
      d: r.restrictions_version,
    });
  return key(a) === key(b);
}
