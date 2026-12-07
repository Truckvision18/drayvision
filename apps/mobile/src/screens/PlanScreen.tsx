import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { RouteCameras } from '../cameras/RouteCameras';
import { NoSafeRoute } from '../components/NoSafeRoute';
import { RouteCard } from '../components/RouteCard';
import { TRAFFIC_DISCLAIMER } from '@drayvision/shared';
import { DestinationPin } from '../map/DestinationPin';
import { MapView, type MapRef } from '../map/MapView';
import { shareRoute } from '../map/share';
import { useTileConfig } from '../map/TileConfigContext';
import { Button, Chip } from '../components/ui';
import { useLocation } from '../location/LocationContext';
import { useNav } from '../navigation/NavContext';
import { activeRoute } from '../navigation/navState';
import { useDestination } from '../preview/DestinationContext';
import { useProfiles } from '../profiles/ProfileContext';
import { planningContext } from '../sponsored/context';
import { SponsoredDetail } from '../sponsored/SponsoredDetail';
import { useDirections } from '../sponsored/useDirections';
import { disclosure, useTollConsent } from '../tolls/TollConsentContext';
import { colors, space } from '../theme';

/**
 * Plan a trip: long-press the map to drop a destination, get truck-safe routes from our API,
 * pick one, start. (Address search needs a geocoder — a metered provider, not yet chosen.)
 *
 * Phase 12: while a facility is being previewed, the planning map may show sponsored pins for
 * that context (a port move, a fuel stop, a facility visit) — parked only, each labelled, and
 * tapping one opens its labelled detail page over the map. They never touch the route.
 */
export function PlanScreen({ onOpenProfiles }: { onOpenProfiles: () => void }) {
  const { state, dispatch } = useNav();
  const { permission } = useLocation();
  const { active, completeness, status } = useProfiles();
  const routable = completeness?.complete === true;
  const { tileConfig } = useTileConfig();
  const mapRef = useRef<MapRef>(null);
  const tolls = useTollConsent();
  const { preview } = useDestination();
  const directions = useDirections();
  const sponsoredContext = planningContext(preview?.facility.kind);
  const [sponsoredOpen, setSponsoredOpen] = useState<string | null>(null);
  useEffect(() => {
    if (sponsoredContext === null) setSponsoredOpen(null);
  }, [sponsoredContext]);
  // Previewing: route cards, or the cameras along the selected route (parked-only, shared gate).
  const [showCameras, setShowCameras] = useState(false);
  useEffect(() => {
    if (state.phase !== 'previewing') setShowCameras(false);
  }, [state.phase]);

  return (
    <View style={styles.fill} testID="plan-screen">
      <View style={styles.profileBar} testID="profile-bar">
        <Text style={styles.profileText} numberOfLines={1}>
          {active ? `Routing as: ${active.name}` : status === 'loading' ? 'Loading truck profiles…' : 'No truck profile'}
        </Text>
        <Button label="Trucks" kind="secondary" onPress={onOpenProfiles} testID="open-profiles" />
      </View>
      <MapView
        ref={mapRef}
        view="plan"
        route={activeRoute(state)}
        onLongPress={(at) => dispatch({ type: 'SET_DESTINATION', destination: at })}
        sponsoredContext={sponsoredContext}
        onSponsoredPress={setSponsoredOpen}
      >
        {state.destination ? <DestinationPin at={state.destination} /> : null}
      </MapView>
      <View style={[styles.panel, showCameras && styles.panelTall]}>{panel()}</View>
      {sponsoredOpen && sponsoredContext ? (
        <View style={styles.overlay} testID="plan-sponsored-overlay">
          <SponsoredDetail
            listingId={sponsoredOpen}
            context={sponsoredContext}
            onBack={() => setSponsoredOpen(null)}
            onDirections={(l) => {
              setSponsoredOpen(null);
              directions({ facilityId: l.facility_id, location: l.location });
            }}
          />
        </View>
      ) : null}
    </View>
  );

  function panel(): React.ReactNode {
    // No route of any kind without a complete truck profile — and no guessed stand-in.
    if (status !== 'loading' && !routable && state.phase !== 'navigating' && state.phase !== 'rerouting') {
      return (
        <View testID="complete-profile">
          <Text style={[styles.hint, styles.blocker]}>
            {completeness?.message ?? 'Add your truck profile — DrayVision plans routes for your exact rig.'}
          </Text>
          <View style={styles.row}>
            <Button label={active ? 'Complete truck profile' : 'Add truck profile'} onPress={onOpenProfiles} testID="complete-profile-button" />
          </View>
        </View>
      );
    }
    if (permission === 'denied') return <Text style={styles.hint}>Location permission is off — DrayVision needs it to route from where you are.</Text>;
    switch (state.phase) {
      case 'idle':
        return state.destination ? (
          <>
            {tolls.consent === 'unknown' ? (
              // Opt-in: until the driver says yes, nothing about the trip is sent for toll pricing.
              <View style={styles.consent} testID="toll-consent">
                <Text style={styles.consentTitle}>Show toll estimates?</Text>
                <Text style={styles.consentText}>{disclosure(tolls.provider)}</Text>
                <View style={styles.row}>
                  <Button label="Not now" kind="secondary" onPress={() => tolls.setConsent(false)} testID="toll-consent-no" />
                  <Button label="Show estimates" onPress={() => tolls.setConsent(true)} testID="toll-consent-yes" />
                </View>
              </View>
            ) : null}
            <Button label="Find truck route" onPress={() => dispatch({ type: 'PLAN' })} testID="find-route" />
          </>
        ) : (
          <Text style={styles.hint}>Long-press the map to set a destination</Text>
        );
      case 'planning':
        return <Text style={styles.hint}>Finding a truck-safe route…</Text>;
      case 'previewing': {
        const selected = state.routes[state.selected] ?? null;
        return (
          <>
            <View style={styles.switchRow}>
              <Chip label="Routes" selected={!showCameras} onPress={() => setShowCameras(false)} testID="plan-show-routes" />
              <Chip label="Cameras on route" selected={showCameras} onPress={() => setShowCameras(true)} testID="plan-show-cameras" />
            </View>
            <ScrollView style={styles.cards}>
              {showCameras && selected ? (
                <RouteCameras route={selected} fromAlongM={0} />
              ) : (
                <>
                  {state.routes.map((r, i) => (
                    <RouteCard key={r.route_id} route={r} selected={i === state.selected} onPress={() => dispatch({ type: 'SELECT', index: i })} />
                  ))}
                  {state.routes.some((r) => r.traffic_on_route.length > 0) ? (
                    <Text style={styles.disclaimer} testID="traffic-disclaimer">
                      {TRAFFIC_DISCLAIMER}
                    </Text>
                  ) : null}
                </>
              )}
            </ScrollView>
            <View style={styles.row}>
              <Button label="Cancel" kind="secondary" onPress={() => dispatch({ type: 'CANCEL' })} />
              <Button
                label="Share"
                kind="secondary"
                onPress={() => {
                  const r = activeRoute(state);
                  if (r) void shareRoute(r, tileConfig, mapRef.current);
                }}
                testID="share-route"
              />
              <Button label="Start" onPress={() => dispatch({ type: 'START' })} testID="start-nav" />
            </View>
          </>
        );
      }
      case 'no-safe-route':
        return (
          <>
            <NoSafeRoute message={state.message} hazards={state.hazards} />
            <View style={styles.row}>
              <Button label="Clear" kind="secondary" onPress={() => dispatch({ type: 'CANCEL' })} />
              <Button label="Try again" onPress={() => dispatch({ type: 'PLAN' })} testID="retry-plan" />
            </View>
          </>
        );
      case 'error':
        return (
          <>
            <Text style={[styles.hint, styles.error]} testID="plan-error">
              {state.message}
            </Text>
            <View style={styles.row}>
              <Button label="Clear" kind="secondary" onPress={() => dispatch({ type: 'CANCEL' })} />
              {state.destination ? <Button label="Try again" onPress={() => dispatch({ type: 'PLAN' })} /> : null}
            </View>
          </>
        );
      default:
        return <Text style={styles.hint}>Trip in progress — see Navigate</Text>;
    }
  }
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: colors.bg },
  panel: { backgroundColor: colors.bg, padding: space.md, maxHeight: '45%' },
  panelTall: { maxHeight: '75%' },
  switchRow: { flexDirection: 'row' },
  cards: { flexGrow: 0 },
  row: { flexDirection: 'row', gap: space.sm, marginTop: space.sm },
  hint: { color: colors.muted, fontSize: 17, textAlign: 'center', paddingVertical: space.sm },
  blocker: { color: colors.warn, fontWeight: '600' },
  profileBar: { flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.sm, backgroundColor: colors.bg },
  profileText: { flex: 3, color: colors.text, fontSize: 16, fontWeight: '600' },
  error: { color: colors.danger },
  disclaimer: { color: colors.muted, fontSize: 12, marginBottom: space.sm },
  consent: { backgroundColor: colors.surface, borderRadius: 12, padding: space.sm, marginBottom: space.sm },
  consentTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
  consentText: { color: colors.muted, fontSize: 14, marginTop: space.xs },
});
