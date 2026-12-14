import React, { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { allowsTurnByTurn, distanceToLine, profileCompleteness, type LngLat, type Route, type TrafficOnRoute, type TruckProfile } from '@drayvision/shared';
import { api as defaultApi, type RoutingApi } from '../api/client';
import { config } from '../config';
import { useLocation } from '../location/LocationContext';
import { syncPrefetch } from '../map/prefetch';
import { useTileConfig } from '../map/TileConfigContext';
import { useProfiles, type ProfilesValue } from '../profiles/ProfileContext';
import { useTollConsent } from '../tolls/TollConsentContext';
import { activeRoute, GUIDANCE_ENDED_SPOKEN, GUIDANCE_WITHDRAWN_SPOKEN, initialNav, navReducer, NO_DETOUR_MESSAGE, type NavEvent, type NavState, type Refusal } from './navState';
import { createPlatformSpeaker } from './platformSpeaker';
import { indexRoute, initialTracker, trackFix, type RouteIndex, type TrackerState } from './progress';
import { VoiceQueue, type Speaker } from './voice';


interface NavValue {
  state: NavState;
  dispatch: React.Dispatch<NavEvent>;
  /** Voice guidance queue (mute / inspect). */
  voice: VoiceQueue;
  /** Live traffic on the active route AHEAD of the truck (fresh feeds only; Phase 7). */
  trafficAhead: TrafficOnRoute[];
}

const NavCtx = createContext<NavValue | null>(null);

export function useNav(): NavValue {
  const v = useContext(NavCtx);
  if (!v) throw new Error('useNav must be used inside <NavProvider>');
  return v;
}


const message = (err: unknown): string => (err instanceof Error ? err.message : 'Routing failed');

/**
 * Ask OUR API for truck routes for the ACTIVE profile — never a routing engine directly.
 * Never guesses a profile: no profile or an incomplete one is a failure with the "complete
 * your truck profile" message (the server enforces the same rule).
 *
 * A reroute is a NEW route: it always goes to the server (never the device cache), where it is
 * safety-validated exactly like an initial route.
 */
async function requestRoutes(
  api: RoutingApi,
  profiles: ProfilesValue,
  profile: TruckProfile | null,
  origin: LngLat,
  destination: LngLat,
  reason: 'initial' | 'reroute',
  wantTolls = false,
  avoid: string[] = [],
): Promise<{ routes: Route[]; refusal: Refusal }> {
  if (!profile) throw new Error('Add a truck profile before planning a route.');
  const completeness = profileCompleteness(profile);
  if (!completeness.complete) throw new Error(completeness.message!);
  // Tolls: only for an initial plan, only with the driver's consent. A reroute while driving
  // needs navigation, not a fresh (metered) toll quote.
  const includeTolls = wantTolls && reason === 'initial';
  const hit = reason === 'initial' && avoid.length === 0 ? profiles.cachedRoute(origin, destination, profile) : null;
  // A cached answer planned without tolls doesn't satisfy a request that now wants them.
  const cached = hit && (!includeTolls || hit.routes.some((r) => r.toll.status !== 'NOT_REQUESTED')) ? hit : null;
  const response =
    cached ??
    (await api.route({
      origin,
      destination_coords: destination,
      truck_profile_id: profile.id,
      departure_time: new Date().toISOString(),
      reason,
      include_tolls: includeTolls,
      avoid_traffic: avoid,
    }));
  // A refusal is never cached on the device: "try again" must ask the server afresh.
  if (!cached && reason === 'initial' && response.routes.length > 0) profiles.cacheRoute(origin, destination, profile, response);
  return { routes: displayable(response.routes, profile), refusal: { message: response.message, hazards: response.blocking_hazards } };
}

/**
 * The device's last line of defence: only routes the server validated (not REJECT) for THIS
 * truck at THIS profile version may be shown. Applies to initial routes and reroutes alike.
 */
export function displayable(routes: Route[], profile: Pick<TruckProfile, 'id' | 'version'>): Route[] {
  return routes.filter(
    (r) =>
      r.safety_result.status !== 'REJECT' &&
      r.safety_result.validated_at !== '' &&
      r.data_versions.truck_profile_id === profile.id &&
      r.data_versions.truck_profile_version === profile.version,
  );
}

/**
 * Owns navigation state and its side effects:
 *  - planning:   ask OUR API for truck routes from the current GPS fix, for the active profile
 *  - navigating: feed every GPS fix through the progress tracker
 *  - rerouting:  re-plan from the current fix (rate-limited by config)
 *  - profile changes: a route planned for another truck (or an older version of this one) is
 *    void — previews are replanned, an active trip reroutes.
 */
export function NavProvider({ children, api = defaultApi, speaker }: { children: React.ReactNode; api?: RoutingApi; speaker?: Speaker }) {
  const [state, dispatch] = useReducer(navReducer, initialNav);
  const voice = useMemo(() => new VoiceQueue(speaker ?? createPlatformSpeaker(), config.voice), [speaker]);
  const { fix } = useLocation();
  const profiles = useProfiles();
  const { consent } = useTollConsent();
  const consentRef = useRef(consent);
  consentRef.current = consent;
  const fixRef = useRef(fix);
  fixRef.current = fix;
  // Effects below read these through refs so a re-render never re-fires a request.
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  const apiRef = useRef(api);
  apiRef.current = api;

  // ---- planning ---------------------------------------------------------------------------
  useEffect(() => {
    if (state.phase !== 'planning') return;
    const origin = fixRef.current?.location;
    if (!origin) {
      dispatch({ type: 'FAIL', message: 'Waiting for a GPS fix — try again in a moment' });
      return;
    }
    let live = true;
    requestRoutes(apiRef.current, profilesRef.current, profilesRef.current.active, origin, state.destination, 'initial', consentRef.current === 'granted')
      .then(({ routes, refusal }) => live && dispatch({ type: 'ROUTES_LOADED', routes, refusal }))
      .catch((err: unknown) => live && dispatch({ type: 'FAIL', message: message(err) }));
    return () => {
      live = false;
    };
  }, [state]);

  // ---- profile changed under a shown / active route -----------------------------------------
  const shown = activeRoute(state);
  const active = profiles.active;
  useEffect(() => {
    if (!shown || (state.phase !== 'previewing' && state.phase !== 'navigating')) return;
    const v = shown.data_versions;
    if (!active || v.truck_profile_id !== active.id || v.truck_profile_version !== active.version) dispatch({ type: 'PROFILE_CHANGED' });
  }, [shown, state.phase, active]);

  // ---- navigating: progress tracking ------------------------------------------------------
  const navRoute = state.phase === 'navigating' ? state.route : null;
  const routeIndex = useMemo<RouteIndex | null>(() => (navRoute ? indexRoute(navRoute) : null), [navRoute]);
  const tracker = useRef<TrackerState>(initialTracker);
  const lastTracked = useRef<{ index: RouteIndex | null; fix: typeof fix }>({ index: null, fix: null });

  useEffect(() => {
    if (!routeIndex || !fix) return;
    // Each GPS fix is processed exactly once per route (renders must never re-feed the tracker).
    if (lastTracked.current.index === routeIndex && lastTracked.current.fix === fix) return;
    if (lastTracked.current.index !== routeIndex) tracker.current = initialTracker; // new route → fresh tracker
    lastTracked.current = { index: routeIndex, fix };
    const { state: next, events } = trackFix(routeIndex, tracker.current, fix, config.navigation);
    tracker.current = next;
    for (const e of events) {
      if (e.type === 'progress') dispatch({ type: 'PROGRESS', progress: e.progress });
      else if (e.type === 'announce') {
        voice.say(e.text, `${routeIndex.route.route_id}:m${e.maneuverIndex}@${e.atM}`);
        dispatch({ type: 'ANNOUNCE', text: e.text });
      } else if (e.type === 'off-route') dispatch({ type: 'OFF_ROUTE' });
      else dispatch({ type: 'ARRIVED' });
    }
  }, [routeIndex, fix, voice]);

  // ---- voice on trip events -----------------------------------------------------------------
  const prevPhase = useRef(state.phase);
  useEffect(() => {
    const was = prevPhase.current;
    prevPhase.current = state.phase;
    if (was === state.phase) return;
    if (state.phase === 'navigating' && was === 'previewing') {
      voice.reset(); // new trip: nothing from the last one is suppressed or replayed
      const first = state.route.maneuvers[0];
      if (first) voice.say(first.verbal_instruction ?? first.instruction, `${state.route.route_id}:depart`);
    }
    if (state.phase === 'rerouting') voice.say('Off route. Finding a truck-safe way back.', `reroute:${Date.now()}`, 'reroute');
    if (state.phase === 'navigating' && was === 'rerouting') voice.say('New route found.', `${state.route.route_id}:rerouted`, 'reroute');
    // Phase 14: the reroute is safe but not cleared for turn-by-turn — say so; never stop silently.
    if (state.phase === 'previewing' && was === 'rerouting') voice.say(GUIDANCE_ENDED_SPOKEN, `planning-only:${Date.now()}`, 'reroute');
    // Phase 14: a pull-back reached the trip under way (GUIDANCE_WITHDRAWN is the only way from
    // navigating back to previewing).
    if (state.phase === 'previewing' && was === 'navigating') voice.say(GUIDANCE_WITHDRAWN_SPOKEN, `withdrawn:${Date.now()}`, 'reroute');
    if (state.phase === 'arrived') voice.say('You have arrived.', `${state.route.route_id}:arrived`, 'arrival');
    if (state.phase === 'no-safe-route' && state.during === 'reroute') {
      voice.say('No verified safe route from here. Stay on roads you know are truck-safe.', `no-safe-route:${Date.now()}`, 'reroute');
    }
  }, [state, voice]);

  // ---- corridor prefetch --------------------------------------------------------------------
  // Only during an active trip, only the route corridor + destination area. Trip over (or a new
  // route) → our old packs are deleted, so nothing outside the current corridor stays prefetched.
  const { tileConfig } = useTileConfig();
  const tripRoute = state.phase === 'navigating' || state.phase === 'rerouting' ? state.route : null;
  useEffect(() => {
    void syncPrefetch(tripRoute, tileConfig).catch(() => undefined); // prefetch is an optimisation, never a blocker
  }, [tripRoute, tileConfig]);

  // ---- rerouting --------------------------------------------------------------------------
  const lastRerouteAt = useRef(0);
  useEffect(() => {
    if (state.phase !== 'rerouting') return;
    const origin = fixRef.current?.location;
    const wait = Math.max(0, lastRerouteAt.current + config.navigation.rerouteMinIntervalSeconds * 1000 - Date.now());
    let live = true;
    const timer = setTimeout(() => {
      if (!origin) return dispatch({ type: 'FAIL', message: 'Lost GPS while rerouting' });
      lastRerouteAt.current = Date.now();
      requestRoutes(apiRef.current, profilesRef.current, profilesRef.current.active, origin, state.destination, 'reroute')
        .then(({ routes, refusal }) => live && dispatch({ type: 'REROUTED', routes, refusal }))
        .catch((err: unknown) => live && dispatch({ type: 'FAIL', message: message(err) }));
    }, wait);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [state]);

  // ---- live traffic ahead (Phase 7) ---------------------------------------------------------
  // While navigating, ask OUR API (never a 511 feed) what lies ahead on this route, every
  // config.traffic.navPollSeconds. Only severe items reach the driver (banner + voice).
  // Phase 14: each answer also carries the server's guidance decision for the route ahead, so a
  // safety pull-back reaches this trip at the next poll (the first poll runs as guidance starts).
  const [trafficAhead, setTrafficAhead] = useState<TrafficOnRoute[]>([]);
  const alongRef = useRef(0);
  alongRef.current = state.phase === 'navigating' ? (state.progress?.alongM ?? 0) : 0;
  const tripRouteId = state.phase === 'navigating' ? state.route.route_id : null;
  useEffect(() => {
    if (state.phase !== 'navigating') {
      setTrafficAhead([]);
      return;
    }
    const geometry = state.route.geometry;
    let live = true;
    const poll = () =>
      apiRef.current.trafficCorridor(geometry, alongRef.current, profilesRef.current.active?.hazmat.carrying ?? undefined).then(
        (r) => {
          if (!live) return;
          setTrafficAhead(r.on_route);
          if (r.guidance && !allowsTurnByTurn(r.guidance)) dispatch({ type: 'GUIDANCE_WITHDRAWN', guidance: r.guidance });
        },
        () => undefined, // keep the last answer; a failed poll never invents traffic
      );
    void poll();
    const timer = setInterval(() => void poll(), config.traffic.navPollSeconds * 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripRouteId]);

  const severeAhead = trafficAhead.find((t) => t.severe && t.distance_along_route_m - alongRef.current <= config.traffic.bannerLookaheadM);
  useEffect(() => {
    if (!severeAhead) return;
    const i = severeAhead.item;
    voice.say(`Caution: ${i.type === 'ROADWORK' ? 'roadwork' : i.type === 'CLOSURE' ? 'closure' : 'incident'} ahead${i.roadway ? ` on ${i.roadway}` : ''}.`, `traffic:${i.id}`, 'reroute');
  }, [severeAhead?.item.id, voice]);

  // ---- reroute OFFER around a severe item (never a silent switch) ------------------------------
  const searching = state.phase === 'navigating' && state.offer?.status === 'searching' ? state.offer.avoiding : null;
  useEffect(() => {
    if (!searching || state.phase !== 'navigating') return;
    const origin = fixRef.current?.location;
    if (!origin) return dispatch({ type: 'OFFER_NONE', message: 'Waiting for a GPS fix — try again in a moment.' });
    let live = true;
    requestRoutes(apiRef.current, profilesRef.current, profilesRef.current.active, origin, state.destination, 'reroute', false, [searching.id])
      .then(({ routes }) => {
        if (!live) return;
        const clearanceM = config.traffic.detourClearanceM;
        const around = routes.find(
          (r) => !r.traffic_on_route.some((t) => t.item.id === searching.id) && distanceToLine(searching.location, r.geometry).distanceM > clearanceM,
        );
        dispatch(around ? { type: 'OFFER_READY', route: around, clearanceM } : { type: 'OFFER_NONE', message: NO_DETOUR_MESSAGE });
      })
      .catch((err: unknown) => live && dispatch({ type: 'OFFER_NONE', message: message(err) }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching?.id]);

  return <NavCtx.Provider value={{ state, dispatch, voice, trafficAhead }}>{children}</NavCtx.Provider>;
}
