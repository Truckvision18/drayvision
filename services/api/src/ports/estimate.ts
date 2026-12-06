import type { TerminalStatus, WaitConfidence, WaitCorrectionKind, WaitEstimate, WaitTimeObservation } from '@drayvision/shared';
import type { AppConfig } from '../../config/index.js';

export interface WaitCorrection {
  facility_id: string;
  at: string;
  kind: WaitCorrectionKind;
}

type WaitCfg = AppConfig['ports']['waits'];

const LOWER: Record<WaitConfidence, WaitConfidence> = { HIGH: 'MEDIUM', MEDIUM: 'LOW', LOW: 'LOW' };

/** Weighted quantile (q in 0..1) of values with weights. */
function weightedQuantile(items: Array<{ v: number; w: number }>, q: number): number {
  const sorted = [...items].sort((a, b) => a.v - b.v);
  const total = sorted.reduce((s, x) => s + x.w, 0);
  let acc = 0;
  for (const x of sorted) {
    acc += x.w;
    if (acc >= q * total - 1e-9) return x.v;
  }
  return sorted.at(-1)!.v;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function agoText(minutes: number): string {
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${Math.round(minutes)} min ago`;
  const h = minutes / 60;
  return h < 10 ? `${h.toFixed(h < 2 ? 1 : 0).replace(/\.0$/, '')} h ago` : `${Math.round(h)} h ago`;
}

const windowText = (minutes: number) => (minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`);

/**
 * THE wait estimate (Phase 11). Pure: the same inputs give the same estimate.
 *
 *  - Observations inside `windowMinutes` make the number: the weighted median, with the
 *    25th–75th percentile as its range (min–max with fewer than 4). Sources are weighted in
 *    order of trust: opt-in GPS trips > "arrived → cleared" gate times > wait reports >
 *    terminal-published status.
 *  - k-anonymity: GPS trip observations count only when at least `minGpsTrips` are in the window.
 *  - Nothing recent: older observations (up to `staleWindowMinutes`) still give an estimate,
 *    labelled old and LOW. Nothing at all: the terminal's own published wait, LOW. Otherwise
 *    NO_DATA — "we won't guess".
 *  - Confidence: HIGH needs ≥ `highMinSamples` weighted observations with the newest within
 *    `freshMinutes`; MEDIUM ≥ `mediumMinSamples` within twice that; anything else is LOW.
 *  - Corrections from drivers on site ("moving fast" / "stopped") newer than the newest
 *    observation lower the confidence one level and open the range: "stopped" → no upper bound,
 *    "moving fast" → down to 0. They are named in the estimate.
 */
export function estimateWait(input: {
  facilityId: string;
  observations: readonly WaitTimeObservation[];
  corrections: readonly WaitCorrection[];
  terminalStatus: TerminalStatus | null;
  now: Date;
  cfg: WaitCfg;
}): WaitEstimate {
  const { facilityId, cfg, now } = input;
  const nowMs = now.getTime();
  const ageMin = (iso: string) => (nowMs - Date.parse(iso)) / 60_000;
  const asOf = now.toISOString();
  const obs = input.observations.filter((o) => o.facility_id === facilityId && o.wait_minutes <= cfg.maxWaitMinutes && ageMin(o.observed_at) >= -5);

  const usable = (maxAge: number, minAge: number) => {
    const inRange = obs.filter((o) => ageMin(o.observed_at) <= maxAge && ageMin(o.observed_at) > minAge);
    const gps = inRange.filter((o) => o.source === 'GEOFENCE_DWELL');
    // k-anonymity: a lone GPS trip is one driver's wait — never shown on its own.
    return inRange.filter((o) => o.source !== 'GEOFENCE_DWELL' || gps.length >= cfg.minGpsTrips).filter((o) => o.source !== 'TERMINAL_FEED');
  };

  let used = usable(cfg.windowMinutes, -Infinity);
  let stale = false;
  if (used.length === 0) {
    used = usable(cfg.staleWindowMinutes, cfg.windowMinutes);
    stale = used.length > 0;
  }
  const status = input.terminalStatus && ageMin(input.terminalStatus.as_of) <= cfg.windowMinutes ? input.terminalStatus : null;
  let fromTerminal = false;
  if (used.length === 0 && status?.wait_minutes != null) {
    used = [{ facility_id: facilityId, observed_at: status.as_of, wait_minutes: status.wait_minutes, source: 'TERMINAL_FEED' }];
    fromTerminal = true;
  }

  const newestObsMs = used.length ? Math.max(...used.map((o) => Date.parse(o.observed_at))) : -Infinity;
  const corrections = input.corrections.filter(
    (c) => c.facility_id === facilityId && ageMin(c.at) <= cfg.correctionWindowMinutes && ageMin(c.at) >= -5 && Date.parse(c.at) > newestObsMs,
  );
  const fast = corrections.filter((c) => c.kind === 'MOVING_FAST');
  const stopped = corrections.filter((c) => c.kind === 'STOPPED');
  const correctionsText = (() => {
    if (corrections.length === 0) return null;
    const latest = Math.min(...corrections.map((c) => ageMin(c.at)));
    const parts: string[] = [];
    if (stopped.length) parts.push(`${plural(stopped.length, 'driver')} on site said the gate is stopped`);
    if (fast.length) parts.push(`${plural(fast.length, 'driver')} on site said the gate is moving fast`);
    const effect = stopped.length > fast.length ? ' — the wait may be longer' : fast.length > stopped.length ? ' — the wait may be shorter' : '';
    return `${parts.join('; ')} (latest ${agoText(latest)})${effect}.`;
  })();

  if (used.length === 0) {
    return {
      status: 'NO_DATA',
      facility_id: facilityId,
      message: 'No data — we won’t guess.',
      corrections_text: correctionsText,
      terminal_status: status,
      as_of: asOf,
    };
  }

  const weighted = used.map((o) => ({ v: o.wait_minutes, w: cfg.weights[o.source] }));
  // Rounded so ten 0.8-weight observations are 8, not 7.999999999999999.
  const effectiveN = Math.round(weighted.reduce((s, x) => s + x.w, 0) * 1e6) / 1e6;
  const round = (m: number) => Math.max(0, Math.round(m / cfg.roundMinutes) * cfg.roundMinutes);
  const typical = round(weightedQuantile(weighted, 0.5));
  let low = round(used.length >= 4 ? weightedQuantile(weighted, 0.25) : Math.min(...used.map((o) => o.wait_minutes)));
  let high: number | null = round(used.length >= 4 ? weightedQuantile(weighted, 0.75) : Math.max(...used.map((o) => o.wait_minutes)));

  const newestAge = ageMin(new Date(newestObsMs).toISOString());
  let confidence: WaitConfidence =
    stale || fromTerminal
      ? 'LOW'
      : effectiveN >= cfg.highMinSamples && newestAge <= cfg.freshMinutes
        ? 'HIGH'
        : effectiveN >= cfg.mediumMinSamples && newestAge <= cfg.freshMinutes * 2
          ? 'MEDIUM'
          : 'LOW';
  if (corrections.length > 0) {
    confidence = LOWER[confidence];
    if (stopped.length > fast.length) high = null;
    else if (fast.length > stopped.length) low = 0;
    else {
      low = 0;
      high = null;
    }
  }

  const count = (s: WaitTimeObservation['source']) => used.filter((o) => o.source === s).length;
  const gpsTrips = count('GEOFENCE_DWELL');
  const gateTimes = count('DRIVER_GATE_TIMES');
  const reports = count('DRIVER_REPORT');
  const oldestMs = Math.min(...used.map((o) => Date.parse(o.observed_at)));

  const basisText = (() => {
    if (fromTerminal) return `From the terminal’s published status (${agoText(newestAge)}) — no driver data yet, low confidence.`;
    const parts: string[] = [];
    if (gpsTrips) parts.push(`${plural(gpsTrips, 'DrayVision trip')}`);
    if (gateTimes) parts.push(`${plural(gateTimes, 'driver gate time')}`);
    if (reports) parts.push(`${plural(reports, 'driver report')}`);
    const sources = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]!;
    if (stale) return `From ${sources} ${agoText(ageMin(new Date(oldestMs).toISOString())).replace(' ago', '')}–${agoText(newestAge)} — old reports, low confidence.`;
    const when = `in the last ${windowText(cfg.windowMinutes)}, newest ${agoText(newestAge)}`;
    if (confidence === 'LOW' && corrections.length === 0) return `Only ${sources} ${when} — too few for a confident estimate, low confidence.`;
    return `From ${sources} ${when}.`;
  })();

  return {
    status: 'ESTIMATE',
    facility_id: facilityId,
    minutes: { typical, low: Math.min(low, typical), high: high === null ? null : Math.max(high, typical) },
    confidence,
    basis: {
      gps_trips: gpsTrips,
      driver_gate_times: gateTimes,
      driver_reports: reports,
      terminal_status: fromTerminal,
      corrections: { moving_fast: fast.length, stopped: stopped.length },
      newest_at: new Date(newestObsMs).toISOString(),
      oldest_at: new Date(oldestMs).toISOString(),
      window_minutes: stale ? cfg.staleWindowMinutes : cfg.windowMinutes,
      stale,
    },
    basis_text: basisText,
    corrections_text: correctionsText,
    terminal_status: status,
    as_of: asOf,
  };
}

/** "About 35 min (30–45) · Low confidence" — what every surface shows, never the number alone. */
export function estimateHeadline(e: WaitEstimate): string {
  if (e.status === 'NO_DATA') return e.message;
  const { typical, low, high } = e.minutes;
  const range = high === null ? ` (${low} min or more)` : low === high ? '' : ` (${low}–${high})`;
  const conf = { HIGH: 'High confidence', MEDIUM: 'Medium confidence', LOW: 'Low confidence' }[e.confidence];
  return `About ${typical} min wait${range} · ${conf}`;
}
