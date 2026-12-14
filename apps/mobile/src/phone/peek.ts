import type { ProfileCompleteness, TruckProfile } from '@drayvision/shared';
import { formatClock, formatDuration } from '../navigation/format';
import { activeRoute, type NavState } from '../navigation/navState';
import type { TollConsent } from '../tolls/TollConsentContext';
import { arrivalLine, milesText, routeFit, truckSummary, type FitStrip } from './trip';

/**
 * What the peek bar says (Addendum v1.3 rules 4–5), as plain data: the fit strip, the "Routing
 * as" line with the truck's numbers (the v1.1 My Truck chip, shown at all times), ONE arrival
 * line and what the big GO pill does right now. The shell attaches the handlers.
 */

export type GoKind = 'start' | 'find' | 'retry' | 'profile' | 'resume' | 'none';
export interface PeekGo {
  kind: GoKind;
  /** The pill's words when they differ from the kind's default ("Add truck" / "Edit truck"). */
  label?: string;
  /** Why GO can't be pressed (VoiceOver). */
  reason?: string;
}

export interface PeekModel {
  fit: FitStrip;
  /** "Routing as: Volvo + 40ft chassis", or why there is no truck. */
  routingAs: string;
  /** "13′6″ · 80,000 lb · 5 axles" (null when there is no truck yet). */
  truck: string | null;
  truckA11y: string;
  arrival: string;
  arrivalTestID: string;
  go: PeekGo;
  /** Routing is blocked until the truck profile is added / completed. */
  profileBlocked: boolean;
}

export interface PeekInput {
  state: NavState;
  active: TruckProfile | null;
  completeness: ProfileCompleteness | null;
  profilesLoading: boolean;
  permissionDenied: boolean;
  consent: TollConsent;
  /** The previewed facility's name, when the destination is one. */
  destinationName: string | null;
  /** A trip is under way (the peek shows while the parked driver looks at another tab). */
  tripRunning: boolean;
  now: number;
}

/** Idle with no destination. */
export const NO_DESTINATION_HINT = 'Long-press the map to set a destination';
const PROFILE_FALLBACK = 'Add your truck profile — DrayVision plans routes for your exact rig.';

export function peekModel(i: PeekInput): PeekModel {
  const { state, active, completeness } = i;
  const route = activeRoute(state);
  const truck = active ? truckSummary(active) || null : null;
  const base = {
    routingAs: active ? `Routing as: ${active.name}` : i.profilesLoading ? 'Loading truck profiles…' : 'No truck profile',
    truck,
    truckA11y: active ? `My Truck: ${active.name}${truck ? `, ${truck}` : ''}` : 'My Truck: no truck profile yet',
    profileBlocked: false,
  };
  const dest = i.destinationName ?? 'your destination';
  const fit = fitFor(i, truck);
  const tripActive = state.phase === 'navigating' || state.phase === 'rerouting';

  // No route of any kind without a complete truck profile — and no guessed stand-in.
  if (!i.profilesLoading && completeness?.complete !== true && !tripActive) {
    return {
      ...base,
      fit,
      arrival: completeness?.message ?? PROFILE_FALLBACK,
      arrivalTestID: 'profile-blocker',
      go: { kind: 'profile', label: active ? 'Edit truck' : 'Add truck' },
      profileBlocked: true,
    };
  }
  if (i.tripRunning) return { ...base, fit, ...tripLine(i, dest), go: { kind: 'resume' } };
  if (i.permissionDenied) {
    return { ...base, fit, arrival: 'Location permission is off — DrayVision needs it to route from where you are.', arrivalTestID: 'arrival-line', go: { kind: 'none', reason: 'location permission is off' } };
  }
  const line = (arrival: string, go: PeekGo, arrivalTestID = 'arrival-line'): PeekModel => ({ ...base, fit, arrival, arrivalTestID, go });
  switch (state.phase) {
    case 'idle':
      return state.destination
        ? line(`${i.destinationName ?? 'Pin dropped'} — ready to check the route for your truck`, { kind: 'find' })
        : line(NO_DESTINATION_HINT, { kind: 'none', reason: 'set a destination first' });
    case 'planning':
      return line('Finding a truck-safe route…', { kind: 'none', reason: 'still checking routes' });
    case 'previewing':
      if (!route || route.safety_result.status === 'REJECT') return line('No route to start', { kind: 'none', reason: 'no verified route' });
      // Phase 14: planned and checked, but not cleared for turn-by-turn — GO says so.
      return route.guidance.mode === 'PLANNING_ONLY'
        ? line(arrivalLine(route, dest, i.consent, i.now), { kind: 'none', label: 'Plan only', reason: `planning only. ${route.guidance.message}` })
        : line(arrivalLine(route, dest, i.consent, i.now), { kind: 'start' });
    case 'no-safe-route':
      return line('Every route we found is blocked for your truck — see why above', { kind: 'retry' });
    case 'error':
      return line(state.message, state.destination ? { kind: 'retry' } : { kind: 'none', reason: 'set a destination first' }, 'plan-error');
    default:
      return { ...base, fit, ...tripLine(i, dest), go: { kind: 'resume' } };
  }
}

function fitFor(i: PeekInput, truck: string | null): FitStrip {
  const route = activeRoute(i.state);
  const h = i.active?.height_m ?? null;
  if (route && h !== null) return routeFit(route, h);
  if (i.state.phase === 'planning') return { tone: 'neutral', text: '⏳ Checking every route against your truck…' };
  if (i.state.phase === 'no-safe-route') return { tone: 'blocked', text: '⛔ No route we could verify fits your truck' };
  if (i.active && i.completeness?.complete === true) return { tone: 'neutral', text: `🚚 Every route is checked for your truck${truck ? ` — ${truck}` : ''}` };
  if (i.profilesLoading) return { tone: 'neutral', text: '🚚 Loading your truck…' };
  return { tone: 'neutral', text: i.active ? '🚚 Finish your truck profile — every route is checked against it' : '🚚 Add your truck — every route is checked against it' };
}

/** During a trip: live remaining time / distance from turn-by-turn progress. */
function tripLine(i: PeekInput, dest: string): { arrival: string; arrivalTestID: string } {
  const s = i.state;
  const route = activeRoute(s);
  if (s.phase === 'arrived') return { arrival: `You have arrived — ${dest}`, arrivalTestID: 'arrival-line' };
  if (!route) return { arrival: s.phase === 'error' ? s.message : 'Trip paused — no verified route right now', arrivalTestID: 'arrival-line' };
  const p = s.phase === 'navigating' ? s.progress : null;
  const remainingS = p?.remainingS ?? route.duration_s;
  const remainingM = p?.remainingM ?? route.distance_m;
  return {
    arrival: `${formatClock(new Date(i.now + remainingS * 1000))} · ${formatDuration(remainingS)} — ${dest} · ${milesText(remainingM)} left`,
    arrivalTestID: 'arrival-line',
  };
}
