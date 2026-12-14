import { HazardSchema, type LineCoordinates } from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';
import { datasetOf, type ActiveDataset } from './dataset.js';
import type { TruckDims } from './judge.js';
import { validateRoute } from './validate.js';

const RIG: TruckDims = { height_m: 4.11, weight_kg: 36_000, length_m: 21, width_m: 2.59, axle_count: 5, hazmat: { carrying: false, classes: [] } };
const THROUGH: LineCoordinates = [
  [-74.0, 40.7],
  [-74.0, 40.71],
];
const CLEAR: LineCoordinates = [
  [-73.9, 40.7],
  [-73.9, 40.71],
];

/**
 * The readiness safety self-check (Phase 13): run the real validator on a synthetic case it must
 * get right — a 13'6" rig under a 3.5 m bridge is REJECTED, the same rig on a clear road PASSES —
 * and confirm the served restriction dataset is loaded. Returns the problem, or null.
 *
 * Synthetic data only: it never touches the served dataset or the validation log.
 */
export function safetySelfCheck(served: ActiveDataset, safety: AppConfig['safety'], now: Date): string | null {
  try {
    if (!served.version) return 'no restriction dataset version is loaded';
    if (safety.requireRestrictionData && served.records.length === 0) return `restriction dataset ${served.version} has no records`;
    const day = now.toISOString().slice(0, 10);
    const bridge = HazardSchema.parse({
      id: 'self-check-bridge',
      type: 'LOW_CLEARANCE',
      location: { lng: -74.0, lat: 40.705 },
      value: 3.5,
      description: 'Readiness self-check: synthetic 3.5 m bridge',
      provenance: {
        source_id: 'self-check',
        source_name: 'Readiness self-check (synthetic)',
        source_kind: 'STATE_DOT',
        source_date: day,
        dataset_version: 'self-check',
        source_record_id: 'self-check-bridge',
        retrieved_at: now.toISOString(),
        url: 'https://example.invalid/self-check',
        rights_id: 'fhwa-nbi',
      },
      confidence: 'HIGH',
    });
    const ds = datasetOf([bridge], 'self-check', safety, 'self-check');
    const blocked = validateRoute(THROUGH, RIG, ds, safety, now, '00000000-0000-4000-8000-00000000c0de');
    if (blocked.status !== 'REJECT') return `safety validator did not reject a 4.11 m truck under a 3.5 m bridge (got ${blocked.status})`;
    const clear = validateRoute(CLEAR, RIG, ds, safety, now, '00000000-0000-4000-8000-00000000c0df');
    if (clear.status === 'REJECT') return 'safety validator rejected a route with no restriction on it';
    return null;
  } catch (e) {
    return `safety validator threw: ${e instanceof Error ? e.message : String(e)}`;
  }
}
