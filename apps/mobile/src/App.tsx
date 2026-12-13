import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StatusBar, StyleSheet, View } from 'react-native';
import { SafeAreaProvider, useSafeAreaFrame, useSafeAreaInsets, type Metrics } from 'react-native-safe-area-context';
import { ApiProvider, useApi } from './api/ApiContext';
import { api as defaultApi, type DrayVisionApi } from './api/client';
import { config } from './config';
import { LocationProvider, useLocation, type LocationSource } from './location/LocationContext';
import { MapAttribution } from './map/MapAttribution';
import { MapLayersProvider } from './map/MapLayersContext';
import type { CameraRef, MapRef } from './map/MapView';
import { shareRoute } from './map/share';
import { TileConfigProvider, useTileConfig } from './map/TileConfigContext';
import { NavProvider, useNav } from './navigation/NavContext';
import { activeRoute, type NavState } from './navigation/navState';
import type { Speaker } from './navigation/voice';
import { MapControls } from './phone/MapControls';
import { MapTabBody } from './phone/MapTabBody';
import { bottomOf, phoneLayout, snapOnActiveTabTap, snapOnTabSwitch, type Snap } from './phone/layout';
import { PeekBar, type GoAction } from './phone/PeekBar';
import { peekModel, type PeekGo } from './phone/peek';
import { PlanMap } from './phone/PlanMap';
import { SheetHost } from './phone/SheetHost';
import { TabBar, type TabKey } from './phone/TabBar';
import { TopBar } from './phone/TopBar';
import { lowBridgeCount } from './phone/trip';
import { TurnBanner } from './phone/TurnBanner';
import { useDestinationSearch } from './phone/useDestinationSearch';
import { useLiveFeeds } from './phone/useLiveFeeds';
import { PortTrackingProvider } from './port/PortTrackingContext';
import { DestinationProvider, useDestination } from './preview/DestinationContext';
import { deviceStore, ProfileProvider, useProfiles, type KeyValueStore } from './profiles/ProfileContext';
import { DriverModeProvider, useNavigationOnly } from './safety/parkedGate';
import { KnowBeforeYouGoScreen } from './screens/KnowBeforeYouGoScreen';
import { NavigateScreen } from './screens/NavigateScreen';
import { PortScreen } from './screens/PortScreen';
import { ProfilesScreen } from './screens/ProfilesScreen';
import { ReportsScreen } from './screens/ReportsScreen';
import { StopsScreen, type StopsPreset } from './screens/StopsScreen';
import { planningContext } from './sponsored/context';
import { SponsoredDetail } from './sponsored/SponsoredDetail';
import { useDirections } from './sponsored/useDirections';
import { colors } from './theme';
import { TollConsentProvider, useTollConsent } from './tolls/TollConsentContext';

/**
 * App shell. One GPS feed (LocationProvider → also drives the parked/moving gate), the driver's
 * Parked/Driving choice (DriverModeProvider — it can only add restrictions), the account's truck
 * profiles (ProfileProvider: server-backed, cached on device), the server's tile configuration +
 * one set of map layer toggles for every map, and one navigation state (NavProvider, which always
 * routes for the active profile), plus the driver's opt-in port wait sharing (Phase 11).
 * `api` / `locationSource` / `store` / `initialMetrics` are injectable for tests.
 */
export default function App({
  api = defaultApi,
  locationSource,
  store,
  speaker,
  initialMetrics,
}: {
  api?: DrayVisionApi;
  speaker?: Speaker;
  locationSource?: LocationSource;
  store?: KeyValueStore;
  /** Screen size + safe-area insets to start from (tests; the device reports its own). */
  initialMetrics?: Metrics;
} = {}) {
  const kv = store ?? deviceStore();
  return (
    <SafeAreaProvider {...(initialMetrics ? { initialMetrics } : {})}>
      <ApiProvider api={api}>
        <LocationProvider {...(locationSource ? { source: locationSource } : {})}>
          <DriverModeProvider>
            <ProfileProvider api={api} store={kv}>
              <TileConfigProvider api={api} store={kv}>
                <MapLayersProvider>
                  <TollConsentProvider api={api} store={kv}>
                    <NavProvider api={api} {...(speaker ? { speaker } : {})}>
                      <PortTrackingProvider>
                        <DestinationProvider>
                          <Shell />
                        </DestinationProvider>
                      </PortTrackingProvider>
                    </NavProvider>
                  </TollConsentProvider>
                </MapLayersProvider>
              </TileConfigProvider>
            </ProfileProvider>
          </DriverModeProvider>
        </LocationProvider>
      </ApiProvider>
    </SafeAreaProvider>
  );
}

/** The five tabs, plus the truck profiles (opened from the fit strip / My Truck chip). */
type ScreenKey = TabKey | 'settings';
const SNAP_RANK: Record<Snap, number> = { peek: 0, half: 1, full: 2 };

/**
 * Whether turn-by-turn guidance owns the Map tab. On while a trip runs (navigating, rerouting,
 * arrived); off before one (idle, planning, previewing). An error or a refusal keeps whatever
 * it interrupted — a failed reroute is still a trip.
 */
function guidanceFor(s: NavState, was: boolean): boolean {
  switch (s.phase) {
    case 'navigating':
    case 'rerouting':
    case 'arrived':
      return true;
    case 'idle':
    case 'planning':
    case 'previewing':
      return false;
    case 'no-safe-route':
      return s.during === 'reroute';
    case 'error':
      return was;
  }
}

/**
 * The iPhone layout (Addendum v1.3): a full-screen map with everything floating over it — the
 * status row and search pill under the Dynamic Island, the navy turn banner, the right-edge map
 * buttons, a three-snap bottom sheet holding the current tab's view above a pinned fit strip /
 * arrival line / GO, and the floating pill tab bar above the home indicator. While a trip runs,
 * the Map tab is turn-by-turn guidance; while the truck isn't confirmed parked (or the driver
 * says Driving), the whole app is navigation only.
 */
function Shell() {
  const api = useApi();
  const frame = useSafeAreaFrame();
  const insets = useSafeAreaInsets();
  const layout = useMemo(
    () => phoneLayout({ width: frame.width, height: frame.height }, { top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left }),
    [frame.width, frame.height, insets.top, insets.right, insets.bottom, insets.left],
  );
  const { state, dispatch } = useNav();
  const { fix, permission } = useLocation();
  const { active, completeness, status } = useProfiles();
  const tolls = useTollConsent();
  const { tileConfig } = useTileConfig();
  const dest = useDestination();
  const directions = useDirections();
  const live = useLiveFeeds(api);

  const [tab, setTab] = useState<ScreenKey>('plan');
  const [snap, setSnap] = useState<Snap>('peek');
  const [stopsPreset, setStopsPreset] = useState<StopsPreset | null>(null);
  const [sponsoredOpen, setSponsoredOpen] = useState<string | null>(null);
  const mapRef = useRef<MapRef>(null);
  const cameraRef = useRef<CameraRef>(null);
  const reveal = useCallback((min: Snap) => setSnap((s) => (SNAP_RANK[s] < SNAP_RANK[min] ? min : s)), []);

  // Turn-by-turn owns the Map tab while a trip runs; starting one brings the driver there.
  const [guidance, setGuidance] = useState(false);
  const nextGuidance = guidanceFor(state, guidance);
  if (nextGuidance !== guidance) {
    setGuidance(nextGuidance);
    if (nextGuidance) {
      setTab('plan');
      setSnap('peek');
      setSponsoredOpen(null);
    }
  }
  // The shared parked gate: while a navigation session is active and the truck isn't confirmed
  // parked (or the driver chose Driving), the app is navigation only — cameras, previews,
  // facilities, sponsored places, reports and profile editing are all replaced by guidance.
  const navigationOnly = useNavigationOnly();

  const search = useDestinationSearch(
    useCallback((m: { target_kind: string }) => {
      // A facility we have no location for can't be routed to: show its preview instead.
      if (m.target_kind === 'NONE') setTab('kbyg');
    }, []),
  );

  const sponsoredContext = planningContext(dest.preview?.facility.kind);
  useEffect(() => {
    if (sponsoredContext === null) setSponsoredOpen(null);
  }, [sponsoredContext]);

  // Open the sheet to half when there is something new to read or decide on the Map tab.
  const consentNeeded = state.phase === 'idle' && state.destination !== null && tolls.consent === 'unknown';
  const revealFor =
    state.phase === 'previewing'
      ? 'routes'
      : state.phase === 'no-safe-route' && state.during === 'planning'
        ? 'refusal'
        : state.phase === 'error' && !guidance
          ? 'error'
          : consentNeeded
            ? 'consent'
            : search.result || search.error
              ? 'search'
              : null;
  useEffect(() => {
    if (revealFor) reveal('half');
  }, [revealFor, reveal]);

  const onTab = useCallback(
    (k: TabKey) => {
      setSponsoredOpen(null);
      if (k === tab) setSnap(snapOnActiveTabTap);
      else {
        setTab(k);
        setSnap(snapOnTabSwitch);
      }
    },
    [tab],
  );
  const openProfiles = useCallback(() => {
    setSponsoredOpen(null);
    setTab('settings');
    setSnap('full');
  }, []);
  const openSponsored = useCallback((id: string) => {
    setSponsoredOpen(id);
    setSnap('full');
  }, []);
  const closeSponsored = useCallback(() => {
    setSponsoredOpen(null);
    setSnap('half');
  }, []);
  const locate = useCallback(() => {
    if (fix) cameraRef.current?.easeTo({ center: [fix.location.lng, fix.location.lat], duration: 600 });
  }, [fix]);

  const route = activeRoute(state);

  if (navigationOnly || (guidance && tab === 'plan')) {
    // Turn-by-turn guidance, inside the safe area: under the status row (Parked/Driving stays
    // reachable) and above the home indicator — or above the tab bar once the truck is parked.
    const p = config.phone;
    return (
      <View style={styles.root} testID="phone-guidance">
        <StatusBar barStyle="light-content" />
        <View
          style={[
            styles.guidance,
            {
              top: bottomOf(layout.statusRow) + p.gap,
              bottom: navigationOnly ? layout.insets.bottom : layout.screen.height - layout.tabBar.y + p.gap,
              left: layout.insets.left,
              right: layout.insets.right,
            },
          ]}
        >
          <NavigateScreen />
        </View>
        <TopBar layout={layout} live={live} />
        {navigationOnly ? null : <TabBar layout={layout} active={tab} onPress={onTab} />}
      </View>
    );
  }

  const peek = peekModel({
    state,
    active,
    completeness,
    profilesLoading: status === 'loading',
    permissionDenied: permission === 'denied',
    consent: tolls.consent,
    destinationName: dest.preview?.facility.name ?? null,
    tripRunning: guidance,
    now: Date.now(),
  });
  const go = goAction(peek.go, {
    start: () => dispatch({ type: 'START' }),
    plan: () => dispatch({ type: 'PLAN' }),
    profiles: openProfiles,
    resume: () => onTab('plan'),
  });

  const body = (() => {
    if (sponsoredOpen && sponsoredContext) {
      return (
        <View style={styles.fill} testID="plan-sponsored-overlay">
          <SponsoredDetail
            listingId={sponsoredOpen}
            context={sponsoredContext}
            onBack={closeSponsored}
            onDirections={(l) => {
              closeSponsored();
              directions({ facilityId: l.facility_id, location: l.location });
            }}
          />
        </View>
      );
    }
    switch (tab) {
      case 'plan':
        return <MapTabBody search={search} live={live} onShare={(r) => void shareRoute(r, tileConfig, mapRef.current)} />;
      case 'kbyg':
        return <KnowBeforeYouGoScreen />;
      case 'port':
        return <PortScreen onOpenKbyg={() => onTab('kbyg')} />;
      case 'stops':
        return <StopsScreen preset={stopsPreset} onShowPlan={() => onTab('plan')} />;
      case 'reports':
        return (
          <ReportsScreen
            onBreakdownHelp={() => {
              setStopsPreset((p) => ({ kind: 'REPAIR', context: 'BREAKDOWN', nonce: (p?.nonce ?? 0) + 1 }));
              onTab('stops');
            }}
          />
        );
      case 'settings':
        return <ProfilesScreen />;
    }
  })();

  const a = layout.attribution;
  return (
    <View style={styles.root} testID="phone-shell">
      <StatusBar barStyle="light-content" />
      <PlanMap ref={mapRef} cameraRef={cameraRef} sponsoredContext={sponsoredContext} onSponsoredPress={openSponsored} />
      <TopBar layout={layout} live={live} {...(guidance ? {} : { search: { query: search.query, setQuery: search.setQuery, submit: search.submit, busy: search.busy } })} />
      {state.phase === 'previewing' && route && route.guidance.mode === 'TURN_BY_TURN' ? <TurnBanner frame={layout.banner} route={route} /> : null}
      <MapAttribution items={tileConfig.attribution} style={{ left: a.x, top: a.y, bottom: undefined, maxWidth: a.width }} />
      {snap === 'peek' ? <MapControls layout={layout} lowBridges={lowBridgeCount(route)} /> : null}
      <SheetHost
        layout={layout}
        snap={snap}
        onSnap={setSnap}
        body={body}
        peekBar={
          <PeekBar
            fit={peek.fit}
            routingAs={peek.routingAs}
            truck={peek.truck}
            arrival={peek.arrival}
            arrivalTestID={peek.arrivalTestID}
            go={go}
            onTruck={openProfiles}
            truckA11y={peek.truckA11y}
            {...(peek.profileBlocked ? { testID: 'complete-profile' } : {})}
          />
        }
        onLocate={locate}
        locateEnabled={fix !== null}
      />
      <TabBar layout={layout} active={tab} onPress={onTab} />
    </View>
  );
}

function goAction(g: PeekGo, on: { start: () => void; plan: () => void; profiles: () => void; resume: () => void }): GoAction {
  switch (g.kind) {
    case 'start':
      return { kind: 'start', onPress: on.start };
    case 'find':
      return { kind: 'find', onPress: on.plan };
    case 'retry':
      return { kind: 'retry', onPress: on.plan };
    case 'profile':
      return { kind: 'profile', label: g.label ?? 'Add truck', onPress: on.profiles };
    case 'resume':
      return { kind: 'resume', onPress: on.resume };
    case 'none':
      return { kind: 'none', reason: g.reason ?? '', ...(g.label ? { label: g.label } : {}) };
  }
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.navy },
  fill: { flex: 1 },
  guidance: { position: 'absolute', overflow: 'hidden' },
});
