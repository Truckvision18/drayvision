import { distanceToLine, type BlockingHazard, type LngLat, type Route, type TrafficItem } from '@drayvision/shared';
import type { Progress } from './progress';

/**
 * Turn-by-turn UI state machine (Phases 4–5). A pure reducer, so it is fully unit-testable.
 * GPS tracking (progress.ts) and the API client dispatch events here; screens only read it.
 */
export type NavState =
  | { phase: 'idle'; destination: LngLat | null }
  | { phase: 'planning'; destination: LngLat }
  | { phase: 'previewing'; destination: LngLat; routes: Route[]; selected: number }
  | { phase: 'navigating'; destination: LngLat; route: Route; progress: Progress | null; lastAnnouncement: string | null; offer: Offer | null }
  | { phase: 'rerouting'; destination: LngLat; route: Route }
  | { phase: 'arrived'; destination: LngLat; route: Route }
  | { phase: 'error'; destination: LngLat | null; message: string }
  /**
   * Phase 5: every candidate the router proposed was rejected by the safety layer. Nothing is
   * offered — not even "with a warning" — and the blocking hazards are listed.
   */
  | { phase: 'no-safe-route'; destination: LngLat; message: string; hazards: BlockingHazard[]; during: 'planning' | 'reroute' };

/**
 * Phase 7: a severe incident ahead → the driver may ask for a way around it. The detour is a
 * NEW route (validated by the server like any other) and is only OFFERED — the driver accepts
 * or keeps the current route. The route never changes silently.
 */
export type Offer =
  | { status: 'searching'; avoiding: TrafficItem }
  | { status: 'ready'; avoiding: TrafficItem; route: Route }
  | { status: 'none'; avoiding: TrafficItem; message: string };

/** What the server said when it offered nothing (NO_VERIFIED_SAFE_ROUTE). */
export interface Refusal {
  message: string | null;
  hazards: BlockingHazard[];
}

export type NavEvent =
  | { type: 'SET_DESTINATION'; destination: LngLat }
  | { type: 'PLAN' }
  | { type: 'ROUTES_LOADED'; routes: Route[]; refusal?: Refusal }
  | { type: 'SELECT'; index: number }
  | { type: 'START' }
  | { type: 'PROGRESS'; progress: Progress }
  | { type: 'ANNOUNCE'; text: string }
  | { type: 'OFF_ROUTE' }
  /** The active truck profile changed (edit or switch): routes for the old truck are void. */
  | { type: 'PROFILE_CHANGED' }
  | { type: 'REROUTED'; routes: Route[]; refusal?: Refusal }
  | { type: 'ARRIVED' }
  | { type: 'OFFER_SEARCH'; avoiding: TrafficItem }
  /** `clearanceM`: how far the detour must stay from the avoided item (config.traffic.detourClearanceM). */
  | { type: 'OFFER_READY'; route: Route; clearanceM: number }
  | { type: 'OFFER_NONE'; message: string }
  | { type: 'ACCEPT_OFFER' }
  | { type: 'DISMISS_OFFER' }
  | { type: 'FAIL'; message: string }
  | { type: 'CANCEL' };

export const initialNav: NavState = { phase: 'idle', destination: null };

/** Safety: never offer a route the safety layer rejected, whatever the server sent. */
const navigable = (routes: Route[]): Route[] => routes.filter((r) => r.safety_result.status !== 'REJECT');

export const NO_DETOUR_MESSAGE = 'No verified safe way around it was found. Stay on your route and use caution.';

export const NO_SAFE_ROUTE_MESSAGE = 'No verified safe route found for your truck. DrayVision will not show a route it could not verify.';

const destinationOf = (s: NavState): LngLat | null => s.destination;

export function navReducer(s: NavState, e: NavEvent): NavState {
  switch (e.type) {
    case 'CANCEL':
      return initialNav;
    case 'FAIL':
      return { phase: 'error', destination: destinationOf(s), message: e.message };
    case 'SET_DESTINATION':
      // Changing the destination mid-trip is not allowed: cancel first.
      return s.phase === 'navigating' || s.phase === 'rerouting' ? s : { phase: 'idle', destination: e.destination };
    case 'PLAN': {
      const destination = destinationOf(s);
      return destination && (s.phase === 'idle' || s.phase === 'error' || s.phase === 'previewing' || s.phase === 'no-safe-route') ? { phase: 'planning', destination } : s;
    }
    case 'ROUTES_LOADED': {
      if (s.phase !== 'planning') return s;
      const routes = navigable(e.routes);
      if (routes.length === 0) {
        return { phase: 'no-safe-route', destination: s.destination, message: e.refusal?.message ?? NO_SAFE_ROUTE_MESSAGE, hazards: e.refusal?.hazards ?? [], during: 'planning' };
      }
      return { phase: 'previewing', destination: s.destination, routes, selected: 0 };
    }
    case 'SELECT':
      return s.phase === 'previewing' && e.index >= 0 && e.index < s.routes.length ? { ...s, selected: e.index } : s;
    case 'START': {
      if (s.phase !== 'previewing') return s;
      const route = s.routes[s.selected];
      return route ? { phase: 'navigating', destination: s.destination, route, progress: null, lastAnnouncement: null, offer: null } : s;
    }
    case 'PROGRESS':
      return s.phase === 'navigating' ? { ...s, progress: e.progress } : s;
    case 'ANNOUNCE':
      return s.phase === 'navigating' ? { ...s, lastAnnouncement: e.text } : s;
    case 'OFF_ROUTE':
      return s.phase === 'navigating' ? { phase: 'rerouting', destination: s.destination, route: s.route } : s;
    case 'REROUTED': {
      if (s.phase !== 'rerouting') return s;
      const [route] = navigable(e.routes);
      return route
        ? { phase: 'navigating', destination: s.destination, route, progress: null, lastAnnouncement: null, offer: null }
        : { phase: 'no-safe-route', destination: s.destination, message: e.refusal?.message ?? NO_SAFE_ROUTE_MESSAGE, hazards: e.refusal?.hazards ?? [], during: 'reroute' };
    }
    case 'PROFILE_CHANGED':
      if (s.phase === 'previewing') return { phase: 'planning', destination: s.destination };
      if (s.phase === 'navigating') return { phase: 'rerouting', destination: s.destination, route: s.route };
      return s;
    case 'OFFER_SEARCH':
      return s.phase === 'navigating' && !s.offer ? { ...s, offer: { status: 'searching', avoiding: e.avoiding } } : s;
    case 'OFFER_READY': {
      if (s.phase !== 'navigating' || s.offer?.status !== 'searching') return s;
      // Last line of defence: only a validated route that really avoids the item can be offered —
      // judged by WHERE the item is, not only its id (an agency may re-publish it under a new id).
      const avoiding = s.offer.avoiding;
      const ok =
        navigable([e.route]).length === 1 &&
        !e.route.traffic_on_route.some((t) => t.item.id === avoiding.id) &&
        distanceToLine(avoiding.location, e.route.geometry).distanceM > e.clearanceM;
      return ok ? { ...s, offer: { status: 'ready', avoiding: s.offer.avoiding, route: e.route } } : { ...s, offer: { status: 'none', avoiding: s.offer.avoiding, message: NO_DETOUR_MESSAGE } };
    }
    case 'OFFER_NONE':
      return s.phase === 'navigating' && s.offer?.status === 'searching' ? { ...s, offer: { status: 'none', avoiding: s.offer.avoiding, message: e.message } } : s;
    case 'ACCEPT_OFFER':
      return s.phase === 'navigating' && s.offer?.status === 'ready'
        ? { phase: 'navigating', destination: s.destination, route: s.offer.route, progress: null, lastAnnouncement: null, offer: null }
        : s;
    case 'DISMISS_OFFER':
      return s.phase === 'navigating' ? { ...s, offer: null } : s;
    case 'ARRIVED':
      return s.phase === 'navigating' ? { phase: 'arrived', destination: s.destination, route: s.route } : s;
  }
}

/**
 * An active navigation session: driving a trip, rerouting, or a reroute that found no safe route.
 * Paired with motion in safety/parkedGate: an active session that isn't parked is navigation only.
 */
export function inNavigationSession(s: NavState): boolean {
  return s.phase === 'navigating' || s.phase === 'rerouting' || (s.phase === 'no-safe-route' && s.during === 'reroute');
}

/** The route currently drawn on the map, if any. */
export function activeRoute(s: NavState): Route | null {
  switch (s.phase) {
    case 'previewing':
      return s.routes[s.selected] ?? null;
    case 'navigating':
    case 'rerouting':
    case 'arrived':
      return s.route;
    default:
      return null;
  }
}
