import { haversineM, type LngLat } from '@drayvision/shared';

export interface TracePoint {
  t: string;
  lng: number;
  lat: number;
  accuracy_m: number | null;
}

export interface DwellConfig {
  queueRadiusM: number;
  gateRadiusM: number;
  minPoints: number;
  maxWaitMinutes: number;
}

/**
 * One opt-in trip's gate wait (Phase 11), from its points near the gate: the time from joining the
 * queue (the first point within `queueRadiusM` of the gate) to passing the gate (the first later
 * point within `gateRadiusM`). Too few points, no gate passage, or an impossible wait → null: the
 * trip contributes nothing rather than a guess. Only the wait and the (rounded) gate time leave
 * this function — never a position.
 */
export function gateDwell(points: readonly TracePoint[], gate: LngLat, cfg: DwellConfig): { wait_minutes: number; gate_at: string } | null {
  const sorted = [...points].sort((a, b) => a.t.localeCompare(b.t));
  const dist = (p: TracePoint) => haversineM({ lng: p.lng, lat: p.lat }, gate);
  const joined = sorted.findIndex((p) => dist(p) <= cfg.queueRadiusM);
  if (joined < 0) return null;
  const passedOffset = sorted.slice(joined).findIndex((p) => dist(p) <= cfg.gateRadiusM);
  if (passedOffset < 0) return null;
  const passed = joined + passedOffset;
  if (passed - joined + 1 < cfg.minPoints) return null;
  const minutes = (Date.parse(sorted[passed]!.t) - Date.parse(sorted[joined]!.t)) / 60_000;
  if (!(minutes >= 0 && minutes <= cfg.maxWaitMinutes)) return null;
  return { wait_minutes: Math.round(minutes), gate_at: sorted[passed]!.t };
}

/**
 * Times stored with anonymous observations are rounded down (default 5 min), so they can't be
 * matched to one truck's gate passage — and never land in the future.
 */
export function roundTime(iso: string, minutes: number): string {
  const step = minutes * 60_000;
  return new Date(Math.floor(Date.parse(iso) / step) * step).toISOString();
}
