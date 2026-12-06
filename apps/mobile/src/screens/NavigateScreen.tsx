import React, { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import type { Maneuver } from '@drayvision/shared';
import { NoSafeRoute } from '../components/NoSafeRoute';
import { ManeuverBanner } from '../components/ManeuverBanner';
import { TrafficBanner } from '../components/TrafficBanner';
import { config } from '../config';
import { DestinationPin } from '../map/DestinationPin';
import { MapView } from '../map/MapView';
import { formatClock, formatDistance, formatDuration } from '../navigation/format';
import { useNav } from '../navigation/NavContext';
import { activeRoute } from '../navigation/navState';
import { usePortTracking } from '../port/PortTrackingContext';
import { colors, space, touch } from '../theme';

/**
 * Turn-by-turn guidance. While driving this screen shows NAVIGATION ONLY: next-maneuver banner,
 * the route, remaining time / distance / arrival time, the step list and voice. No cameras,
 * previews, uploads or sponsored content (the map hides those layers on this view, and the app
 * shell hides the other tabs until the truck is parked).
 */
export function NavigateScreen() {
  const { state, dispatch, voice, trafficAhead } = useNav();
  const tracking = usePortTracking();
  const [showSteps, setShowSteps] = useState(false);
  const [muted, setMuted] = useState(voice.isMuted);
  const route = activeRoute(state);

  if (state.phase === 'no-safe-route' && state.during === 'reroute') {
    // Every reroute candidate was rejected by the safety layer: nothing is drawn, the reasons are listed.
    return (
      <View style={styles.empty} testID="nav-no-safe-route">
        <NoSafeRoute message={state.message} hazards={state.hazards} />
        <Text style={styles.muted}>Stay on roads you know are truck-safe.</Text>
        <View style={styles.errorButtons}>
          <Pressable accessibilityRole="button" onPress={() => dispatch({ type: 'PLAN' })} style={styles.retry} testID="nav-retry">
            <Text style={styles.endText}>Try again</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => dispatch({ type: 'CANCEL' })} style={styles.end} testID="end-trip">
            <Text style={styles.endText}>End</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (state.phase === 'error' && state.destination) {
    // Mid-trip failure (e.g. every reroute candidate failed safety): say so here, on the
    // driving screen — never fall back to showing an unvalidated route.
    return (
      <View style={styles.empty} testID="nav-error">
        <Text style={styles.errorText}>{state.message}</Text>
        <Text style={styles.muted}>Stay on roads you know are truck-safe. DrayVision will not show a route it couldn’t verify.</Text>
        <View style={styles.errorButtons}>
          <Pressable accessibilityRole="button" onPress={() => dispatch({ type: 'PLAN' })} style={styles.retry} testID="nav-retry">
            <Text style={styles.endText}>Try again</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => dispatch({ type: 'CANCEL' })} style={styles.end} testID="end-trip">
            <Text style={styles.endText}>End</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (!route || (state.phase !== 'navigating' && state.phase !== 'rerouting' && state.phase !== 'arrived')) {
    return (
      <View style={styles.empty} testID="screen-Navigate">
        <Text style={styles.muted}>No active trip — plan one on the Plan tab.</Text>
      </View>
    );
  }

  const maneuvers = route.maneuvers;
  const progress = state.phase === 'navigating' ? state.progress : null;
  const nextIndex = progress ? progress.nextManeuverIndex : Math.min(1, maneuvers.length - 1);
  const next = maneuvers[nextIndex];
  const toNext = progress ? progress.distanceToNextManeuverM : maneuvers[0]?.distance_m ?? 0;
  const remainingS = progress?.remainingS ?? route.duration_s;
  const upcoming = maneuvers.slice(nextIndex);

  return (
    <View style={styles.fill} testID="screen-Navigate">
      {state.phase === 'rerouting' ? (
        <View style={[styles.status, styles.rerouting]} testID="rerouting-banner">
          <Text style={styles.statusText}>Off route — finding a truck-safe way back…</Text>
        </View>
      ) : state.phase === 'arrived' ? (
        <View style={[styles.status, styles.arrived]} testID="arrived-banner">
          <Text style={styles.statusText}>You have arrived</Text>
        </View>
      ) : next ? (
        <ManeuverBanner maneuver={next} distanceM={toNext} />
      ) : null}

      {state.phase === 'navigating' ? (
        <TrafficBanner
          ahead={trafficAhead.find((t) => t.severe && t.distance_along_route_m - (progress?.alongM ?? 0) <= config.traffic.bannerLookaheadM)}
          alongM={progress?.alongM ?? 0}
          offer={state.offer}
          currentDurationS={remainingS}
          onFindDetour={(item) => dispatch({ type: 'OFFER_SEARCH', avoiding: item })}
          onAccept={() => dispatch({ type: 'ACCEPT_OFFER' })}
          onDismiss={() => dispatch({ type: 'DISMISS_OFFER' })}
        />
      ) : null}

      {tracking.session ? (
        // Gate-wait sharing is on for this trip (Phase 11): say so, and stopping is one tap — while driving too.
        <Pressable accessibilityRole="button" onPress={() => void tracking.stop('driver')} disabled={tracking.busy} style={styles.sharing} testID="nav-tracking-stop">
          <Text style={styles.sharingText}>Sharing gate wait · Stop</Text>
        </Pressable>
      ) : null}

      {showSteps ? (
        <FlatList
          style={styles.steps}
          testID="maneuver-list"
          data={upcoming}
          keyExtractor={(m, i) => `${nextIndex + i}:${m.begin_shape_index}`}
          renderItem={({ item, index }) => <Step maneuver={item} first={index === 0} distanceM={index === 0 ? toNext : item.distance_m} />}
        />
      ) : (
        <MapView view="navigate" route={route} followUser={state.phase !== 'arrived'} showLayerToggles={false}>
          <DestinationPin at={state.destination} />
        </MapView>
      )}

      <View style={styles.footer}>
        <View style={styles.footerText}>
          <Text style={styles.big} testID="remaining">
            {formatDuration(remainingS)} · {formatDistance(progress?.remainingM ?? route.distance_m)}
          </Text>
          <Text style={styles.eta} testID="arrival-estimate">
            Arrive {formatClock(new Date(Date.now() + remainingS * 1000))}
          </Text>
          <Text style={styles.muted} testID="route-versions">
            Graph {route.data_versions.routing_graph} · restrictions {route.data_versions.restrictions} · truck v{route.data_versions.truck_profile_version}
          </Text>
        </View>
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={() => setShowSteps((s) => !s)} style={styles.small} testID="toggle-steps">
            <Text style={styles.smallText}>{showSteps ? 'Map' : 'Steps'}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: muted }}
            onPress={() => {
              voice.setMuted(!muted);
              setMuted(!muted);
            }}
            style={styles.small}
            testID="toggle-voice"
          >
            <Text style={styles.smallText}>{muted ? 'Unmute' : 'Mute'}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => dispatch({ type: 'CANCEL' })} style={styles.end} testID="end-trip">
            <Text style={styles.endText}>{state.phase === 'arrived' ? 'Done' : 'End'}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function Step({ maneuver, distanceM, first }: { maneuver: Maneuver; distanceM: number; first: boolean }) {
  return (
    <View style={[styles.step, first && styles.stepNext]} testID="maneuver-step">
      <Text style={styles.stepDist}>{formatDistance(distanceM)}</Text>
      <View style={styles.stepBody}>
        <Text style={styles.stepText}>{maneuver.instruction}</Text>
        {maneuver.street_names.length > 0 ? <Text style={styles.muted}>{maneuver.street_names.join(' / ')}</Text> : null}
        <View style={styles.badges}>
          {maneuver.toll ? <Text style={styles.badge}>Toll</Text> : null}
          {maneuver.ferry ? <Text style={styles.badge}>Ferry</Text> : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sharing: { minHeight: touch.minTarget, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.surface, borderBottomWidth: 2, borderBottomColor: colors.accent },
  sharingText: { color: colors.text, fontSize: 16, fontWeight: '700' },
  fill: { flex: 1, backgroundColor: colors.bg },
  empty: { flex: 1, backgroundColor: colors.bg, padding: space.lg, justifyContent: 'center' },
  muted: { color: colors.muted, fontSize: 13 },
  status: { padding: space.md },
  rerouting: { backgroundColor: '#7c2d12' },
  arrived: { backgroundColor: '#14532d' },
  statusText: { color: '#fff', fontSize: 22, fontWeight: '700' },
  steps: { flex: 1 },
  step: { flexDirection: 'row', padding: space.md, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.surface, gap: space.md },
  stepNext: { backgroundColor: colors.surface },
  stepDist: { color: colors.accent, fontWeight: '700', width: 72 },
  stepBody: { flex: 1 },
  stepText: { color: colors.text, fontSize: 16 },
  badges: { flexDirection: 'row', gap: space.xs, marginTop: 2 },
  badge: { color: colors.warn, borderColor: colors.warn, borderWidth: 1, borderRadius: 4, paddingHorizontal: 4, fontSize: 11, fontWeight: '700' },
  footer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: space.md, backgroundColor: colors.surface, gap: space.sm },
  footerText: { flexShrink: 1 },
  big: { color: colors.text, fontSize: 22, fontWeight: '700' },
  eta: { color: colors.text, fontSize: 16 },
  buttons: { flexDirection: 'row', gap: space.xs },
  small: { minHeight: touch.minTarget, minWidth: 64, borderRadius: 12, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.sm },
  smallText: { color: colors.text, fontWeight: '700' },
  end: { minHeight: touch.minTarget, minWidth: 72, borderRadius: 12, backgroundColor: colors.danger, alignItems: 'center', justifyContent: 'center' },
  endText: { color: '#fff', fontSize: 18, fontWeight: '700' },
  errorText: { color: colors.danger, fontSize: 22, fontWeight: '700', textAlign: 'center', marginBottom: space.sm },
  errorButtons: { flexDirection: 'row', gap: space.sm, justifyContent: 'center', marginTop: space.lg },
  retry: { minHeight: touch.minTarget, minWidth: 120, borderRadius: 12, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' },
});
