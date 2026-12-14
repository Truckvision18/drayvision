import { CONFIDENCE_RANK, formatHeight, formatWeight, type CompleteTruckProfile, type Hazard, type HazardVerdict } from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';

export type TruckDims = Pick<CompleteTruckProfile, 'height_m' | 'weight_kg' | 'length_m' | 'width_m' | 'axle_count'> & {
  hazmat: { carrying: boolean; classes: readonly number[] };
};

export interface Judgement {
  verdict: HazardVerdict;
  reason: string;
}

const DAY_MS = 86_400_000;

/**
 * Judge one restriction record for one truck. Fail-safe by construction:
 *  - unknown data never clears a truck: UNKNOWN_CLEARANCE / UNKNOWN_WEIGHT_LIMIT are CRITICAL;
 *  - a record below safety.minConfidenceToClear can make a route CRITICAL but can never clear
 *    it — "fits" from low-confidence data is a WARNING;
 *  - "fits" from source data older than safety.staleSourceDays is a WARNING ("re-verify").
 * Every margin and threshold comes from config.safety.
 */
export function judgeHazard(h: Hazard, p: TruckDims, s: AppConfig['safety'], now: Date): Judgement {
  const critical = (reason: string): Judgement => ({ verdict: 'CRITICAL', reason });
  const warning = (reason: string): Judgement => ({ verdict: 'WARNING', reason });
  /** The record says the truck is fine — is the record good enough to say so? */
  const fits = (what: string): Judgement => {
    if (CONFIDENCE_RANK[h.confidence] < CONFIDENCE_RANK[s.minConfidenceToClear]) {
      return warning(`${what} — only ${h.confidence.toLowerCase()}-confidence data (${h.provenance.source_name}); check the posted sign`);
    }
    const ageDays = (now.getTime() - Date.parse(`${h.provenance.source_date}T00:00:00Z`)) / DAY_MS;
    if (ageDays > s.staleSourceDays) return warning(`${what} — source data from ${h.provenance.source_date}; check the posted sign`);
    return { verdict: 'CLEAR', reason: what };
  };

  switch (h.type) {
    case 'LOW_CLEARANCE': {
      const clearance = h.value!;
      const needed = p.height_m + s.clearanceMarginM;
      if (clearance < needed) {
        return critical(`Clearance ${formatHeight(clearance)} is too low for your ${formatHeight(p.height_m)} truck (needs ${formatHeight(needed)} with margin)`);
      }
      if (clearance < needed + s.clearanceWarnBandM) return warning(`Tight clearance: ${formatHeight(clearance)} for your ${formatHeight(p.height_m)} truck`);
      return fits(`Clearance ${formatHeight(clearance)}`);
    }
    case 'UNKNOWN_CLEARANCE':
      return critical(`Structure with unknown clearance — not verified safe for your ${formatHeight(p.height_m)} truck`);
    case 'WEIGHT_LIMIT': {
      const gross = p.weight_kg + s.weightMarginKg;
      if (h.value! < gross) return critical(`Weight limit ${formatWeight(h.value!)} is below your ${formatWeight(p.weight_kg)} truck`);
      return fits(`Weight limit ${formatWeight(h.value!)}`);
    }
    case 'UNKNOWN_WEIGHT_LIMIT':
      return critical('Load-posted structure — the posted weight limit is not in our verified data');
    case 'TRUCK_RESTRICTION':
      switch (h.restriction) {
        case 'NO_TRUCKS':
          return critical('Trucks prohibited');
        case 'PARKWAY':
          return critical('Parkway — commercial vehicles prohibited');
        case 'CLOSED':
          return critical('Structure closed to traffic');
        case 'MAX_LENGTH':
          return h.value! < p.length_m ? critical(`Length limit ${h.value} m is below your ${p.length_m} m truck`) : fits(`Length limit ${h.value} m`);
        case 'MAX_WIDTH':
          return h.value! < p.width_m ? critical(`Width limit ${h.value} m is below your ${p.width_m} m truck`) : fits(`Width limit ${h.value} m`);
        case 'MAX_AXLES':
          return h.value! < p.axle_count ? critical(`Axle limit ${h.value} is below your ${p.axle_count}-axle truck`) : fits(`Axle limit ${h.value}`);
        default:
          return critical('Truck restriction of an unknown kind');
      }
    case 'HAZMAT_RESTRICTION': {
      if (!p.hazmat.carrying) return { verdict: 'CLEAR', reason: 'Hazmat restriction — you are not carrying hazmat' };
      const banned = h.hazmat_classes.length === 0 || p.hazmat.classes.some((c) => (h.hazmat_classes as readonly number[]).includes(c));
      if (banned) return critical(`Hazmat prohibited (${h.hazmat_classes.length ? `class ${h.hazmat_classes.join(', ')}` : 'all classes'})`);
      return fits(`Hazmat restriction (class ${h.hazmat_classes.join(', ')}) does not cover your load`);
    }
    case 'ADVISORY':
      return warning(h.description);
  }
}
