import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { TRAFFIC_DISCLAIMER, type DestinationMatch, type Route } from '@drayvision/shared';
import { RouteCameras } from '../cameras/RouteCameras';
import { NoSafeRoute } from '../components/NoSafeRoute';
import { PlanningOnlyNotice } from '../components/PlanningOnlyNotice';
import { RouteCard } from '../components/RouteCard';
import { Button, Chip } from '../components/ui';
import { LayerToggles } from '../map/LayerToggles';
import { useNav } from '../navigation/NavContext';
import { disclosure, useTollConsent } from '../tolls/TollConsentContext';
import { colors, space } from '../theme';
import { routeOptionNames, tripStats } from './trip';
import { feedLine, type LiveStatus } from './useLiveFeeds';
import type { DestinationSearchState } from './useDestinationSearch';

const ENTRANCE_BADGE: Record<DestinationMatch['target_kind'], string> = {
  VERIFIED_ENTRANCE: 'Verified truck entrance',
  ADDRESS_POINT: 'Truck entrance not yet verified',
  NONE: 'No location on file yet',
};

/**
 * The Map tab's sheet body (Addendum v1.3 rule 4). At half: the stats row (Arrive / Drive /
 * Distance / Tolls est.) and the plain-word route options; at full, everything else with its
 * own scrolling: destinations (search results), cameras on the route, share / cancel, the map
 * layers and the live-data status. Above it, pinned, is the peek bar (fit strip, arrival, GO).
 */
export function MapTabBody({
  search,
  live,
  onShare,
}: {
  search: DestinationSearchState;
  live: LiveStatus;
  onShare: (r: Route) => void;
}) {
  const { state, dispatch } = useNav();
  const tolls = useTollConsent();
  const [showCameras, setShowCameras] = useState(false);
  useEffect(() => {
    if (state.phase !== 'previewing') setShowCameras(false);
  }, [state.phase]);
  const now = Date.now();

  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" testID="map-tab-body">
      {state.phase === 'idle' && state.destination && tolls.consent === 'unknown' ? (
        // Opt-in: until the driver says yes, nothing about the trip is sent for toll pricing.
        <View style={styles.card} testID="toll-consent">
          <Text style={styles.cardTitle}>Show toll estimates?</Text>
          <Text style={styles.cardText}>{disclosure(tolls.provider)}</Text>
          <View style={styles.row}>
            <Button label="Not now" kind="secondary" onPress={() => tolls.setConsent(false)} testID="toll-consent-no" />
            <Button label="Show estimates" onPress={() => tolls.setConsent(true)} testID="toll-consent-yes" />
          </View>
        </View>
      ) : null}

      {search.result || search.error ? <SearchResults search={search} /> : null}

      {state.phase === 'previewing' ? (
        <Previewing
          routes={state.routes}
          selected={state.selected}
          now={now}
          showCameras={showCameras}
          setShowCameras={setShowCameras}
          consent={tolls.consent}
          onSelect={(i) => dispatch({ type: 'SELECT', index: i })}
          onCancel={() => dispatch({ type: 'CANCEL' })}
          onShare={onShare}
        />
      ) : null}

      {state.phase === 'no-safe-route' && state.during === 'planning' ? (
        <>
          <NoSafeRoute message={state.message} hazards={state.hazards} />
          <View style={styles.row}>
            <Button label="Clear" kind="secondary" onPress={() => dispatch({ type: 'CANCEL' })} />
          </View>
        </>
      ) : null}

      {state.phase === 'error' ? (
        <View style={styles.row}>
          <Button label="Clear" kind="secondary" onPress={() => dispatch({ type: 'CANCEL' })} />
        </View>
      ) : null}

      {state.phase === 'idle' && !state.destination && !search.result ? (
        <Text style={styles.hint}>Search above, or long-press the map, to set where you’re going. Every route is checked against your truck before it’s shown.</Text>
      ) : null}

      <View style={styles.section}>
        <LayerToggles inline />
      </View>

      <View style={styles.section} testID="live-data">
        <Text style={styles.sectionTitle}>Live data</Text>
        <Text style={[styles.cardText, live.state === 'live' ? styles.ok : styles.warn]}>{live.summary}</Text>
        {live.feeds.map((f) => (
          <Text key={f.feed_id} style={styles.cardText} testID={`live-feed-${f.feed_id}`}>
            {feedLine(f)}
          </Text>
        ))}
      </View>
    </ScrollView>
  );
}

function Previewing({
  routes,
  selected,
  now,
  showCameras,
  setShowCameras,
  consent,
  onSelect,
  onCancel,
  onShare,
}: {
  routes: Route[];
  selected: number;
  now: number;
  showCameras: boolean;
  setShowCameras: (on: boolean) => void;
  consent: ReturnType<typeof useTollConsent>['consent'];
  onSelect: (i: number) => void;
  onCancel: () => void;
  onShare: (r: Route) => void;
}) {
  const route = routes[selected] ?? null;
  const names = routeOptionNames(routes);
  return (
    <>
      {/* Phase 14: the selected route can be planned with but not guided — said before anything else. */}
      <PlanningOnlyNotice route={route} />
      {route ? (
        <View style={styles.stats} accessibilityRole="summary" testID="trip-stats">
          {tripStats(route, consent, now).map((s) => (
            <View key={s.key} style={styles.stat} accessible accessibilityLabel={`${s.label}: ${s.value}`} testID={`stat-${s.key}`}>
              <Text style={styles.statLabel}>{s.label}</Text>
              <Text style={styles.statValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
                {s.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {showCameras && route ? (
        <RouteCameras route={route} fromAlongM={0} />
      ) : (
        <>
          {routes.map((r, i) => (
            <RouteCard key={r.route_id} route={r} selected={i === selected} option={names[i]!} onPress={() => onSelect(i)} />
          ))}
          {routes.some((r) => r.traffic_on_route.length > 0) ? (
            <Text style={styles.disclaimer} testID="traffic-disclaimer">
              {TRAFFIC_DISCLAIMER}
            </Text>
          ) : null}
        </>
      )}
      <View style={styles.row}>
        <Chip label="Routes" selected={!showCameras} onPress={() => setShowCameras(false)} testID="plan-show-routes" />
        <Chip label="Cameras on route" selected={showCameras} onPress={() => setShowCameras(true)} testID="plan-show-cameras" />
      </View>
      <View style={styles.row}>
        <Button label="Cancel" kind="secondary" onPress={onCancel} />
        <Button label="Share" kind="secondary" onPress={() => route && onShare(route)} testID="share-route" />
      </View>
    </>
  );
}

function SearchResults({ search }: { search: DestinationSearchState }) {
  const r = search.result;
  return (
    <View style={styles.section} testID="search-results">
      <View style={styles.rowBetween}>
        <Text style={styles.sectionTitle}>Destinations</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Clear search results" onPress={search.clear} style={styles.clear} testID="search-clear">
          <Text style={styles.clearText}>Clear</Text>
        </Pressable>
      </View>
      {search.error ? (
        <Text style={[styles.cardText, styles.error]} testID="search-error">
          {search.error}
        </Text>
      ) : null}
      {r?.message ? (
        <Text style={styles.cardText} testID="search-no-match">
          {r.message}
        </Text>
      ) : null}
      {r?.matches.map((m) => (
        <Pressable
          key={m.facility_id}
          accessibilityRole="button"
          accessibilityHint="Previews this destination and checks the route for your truck"
          onPress={() => search.pick(m)}
          style={styles.match}
          testID={`search-match-${m.facility_id}`}
        >
          <Text style={styles.matchName}>{m.name}</Text>
          <Text style={styles.cardText}>{m.street_address}</Text>
          <Text style={[styles.badge, m.target_kind === 'VERIFIED_ENTRANCE' ? styles.ok : styles.warn]}>{ENTRANCE_BADGE[m.target_kind]}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingHorizontal: 10, paddingBottom: space.md, gap: space.sm },
  card: { backgroundColor: colors.surface, borderRadius: 12, padding: space.sm, gap: space.xs },
  cardTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
  cardText: { color: colors.muted, fontSize: 14 },
  row: { flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  hint: { color: colors.muted, fontSize: 15, paddingVertical: space.xs },
  stats: { flexDirection: 'row', backgroundColor: colors.surface, borderRadius: 12, paddingVertical: 6 },
  stat: { flex: 1, alignItems: 'center', minHeight: 44, justifyContent: 'center' },
  statLabel: { color: colors.muted, fontSize: 12, fontWeight: '600' },
  statValue: { color: colors.text, fontSize: 17, fontWeight: '800' },
  disclaimer: { color: colors.muted, fontSize: 12 },
  section: { gap: space.xs, marginTop: space.xs },
  sectionTitle: { color: colors.text, fontSize: 16, fontWeight: '800' },
  match: { backgroundColor: colors.surface, borderRadius: 12, padding: space.sm, minHeight: 44 },
  matchName: { color: colors.text, fontSize: 16, fontWeight: '700' },
  badge: { fontSize: 13, fontWeight: '700', marginTop: 2 },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  error: { color: colors.danger },
  clear: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.sm },
  clearText: { color: colors.blueLight, fontSize: 15, fontWeight: '700' },
});
