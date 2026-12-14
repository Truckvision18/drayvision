import { WAIT_CONFIDENCE_TEXT, WeekdaySchema, zoneDistanceText, type GateHours, type PortSharingTerms, type TerminalMove, type WaitEstimate, type Weekday } from '@drayvision/shared';

const DAY: Record<Weekday, string> = { MON: 'Mon', TUE: 'Tue', WED: 'Wed', THU: 'Thu', FRI: 'Fri', SAT: 'Sat', SUN: 'Sun' };
const ORDER = WeekdaySchema.options;

/** "Mon–Fri", "Sat", "Mon, Wed": consecutive days collapse into a range. */
export function daysText(days: readonly Weekday[]): string {
  const idx = [...new Set(days)].map((d) => ORDER.indexOf(d)).sort((a, b) => a - b);
  const runs: Array<[number, number]> = [];
  for (const i of idx) {
    const last = runs.at(-1);
    if (last && i === last[1] + 1) last[1] = i;
    else runs.push([i, i]);
  }
  return runs.map(([a, b]) => (a === b ? DAY[ORDER[a]!] : b === a + 1 ? `${DAY[ORDER[a]!]}, ${DAY[ORDER[b]!]}` : `${DAY[ORDER[a]!]}–${DAY[ORDER[b]!]}`)).join(', ');
}

/** "Mon–Fri 06:00–18:00 · Empty returns only" — as published, terminal local time. */
export function gateHoursText(h: GateHours): string {
  return `${daysText(h.days)} ${h.open}–${h.close}${h.note ? ` · ${h.note}` : ''}`;
}

/**
 * The one way a wait is shown: "About 35 min wait (30–45) · High confidence". A number never
 * appears without its confidence; NO_DATA says so instead of guessing.
 */
export function waitHeadline(e: WaitEstimate): string {
  if (e.status === 'NO_DATA') return e.message;
  const { typical, low, high } = e.minutes;
  const range = high === null ? ` (${low} min or more)` : low === high ? '' : ` (${low}–${high})`;
  return `About ${typical} min wait${range} · ${WAIT_CONFIDENCE_TEXT[e.confidence]}`;
}

/** "Appointment required", "No appointment needed", or nothing when the terminal doesn't say. */
export function appointmentText(m: TerminalMove): string | null {
  if (m.appointment_required === true) return 'Appointment required';
  if (m.appointment_required === false) return 'No appointment needed';
  return null;
}

/** The opt-in disclosure, from the server's own terms. */
export function sharingTermsText(t: PortSharingTerms): string[] {
  return [
    `Only for this trip, and only within ${zoneDistanceText(t.zone_radius_m)} of the gate — nothing is sent from anywhere else.`,
    'Only the time from joining the gate line to passing the gate is kept, without your name on it. Other drivers never see your position.',
    `Your positions are deleted within ${t.raw_retention_days} days. Stop any time; it stops on its own when you arrive, end the trip, or after ${t.max_session_hours} h.`,
  ];
}
