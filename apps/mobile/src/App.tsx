import React, { useEffect, useState } from 'react';
import { Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { ApiProvider } from './api/ApiContext';
import { api as defaultApi, type DrayVisionApi } from './api/client';
import {
  LocationProvider,
  useLocation,
  type LocationSource,
} from './location/LocationContext';
import { NavProvider, useNav } from './navigation/NavContext';
import type { Speaker } from './navigation/voice';
import { MapLayersProvider } from './map/MapLayersContext';
import { TileConfigProvider } from './map/TileConfigContext';
import {
  deviceStore,
  ProfileProvider,
  type KeyValueStore,
} from './profiles/ProfileContext';
import { FacilitiesScreen } from './screens/FacilitiesScreen';
import { KnowBeforeYouGoScreen } from './screens/KnowBeforeYouGoScreen';
import { NavigateScreen } from './screens/NavigateScreen';
import { PlanScreen } from './screens/PlanScreen';
import { ProfilesScreen } from './screens/ProfilesScreen';
import { ReportsScreen } from './screens/ReportsScreen';
import { TollConsentProvider } from './tolls/TollConsentContext';
import { colors, touch } from './theme';

const TABS = [
  { key: 'plan', label: 'Plan' },
  { key: 'navigate', label: 'Navigate' },
  { key: 'kbyg', label: 'Know Before' },
  { key: 'facilities', label: 'Facilities' },
  { key: 'reports', label: 'Reports' },
  { key: 'settings', label: 'Trucks' },
] as const;

type TabKey = (typeof TABS)[number]['key'];

/**
 * App shell. One GPS feed (LocationProvider → also drives the parked/moving gate), the
 * account's truck profiles (ProfileProvider: server-backed, cached on device), the server's
 * tile configuration + one set of map layer toggles for every map, and one navigation state
 * (NavProvider, which always routes for the active profile).
 * `api` / `locationSource` / `store` are injectable for tests.
 */
export default function App({
  api = defaultApi,
  locationSource,
  store,
  speaker,
}: {
  api?: DrayVisionApi;
  speaker?: Speaker;
  locationSource?: LocationSource;
  store?: KeyValueStore;
} = {}) {
  const kv = store ?? deviceStore();
  return (
    <SafeAreaProvider>
      <ApiProvider api={api}>
        <LocationProvider
          {...(locationSource ? { source: locationSource } : {})}
        >
          <ProfileProvider api={api} store={kv}>
            <TileConfigProvider api={api} store={kv}>
              <MapLayersProvider>
                <TollConsentProvider api={api} store={kv}>
                  <NavProvider api={api} {...(speaker ? { speaker } : {})}>
                    <Shell />
                  </NavProvider>
                </TollConsentProvider>
              </MapLayersProvider>
            </TileConfigProvider>
          </ProfileProvider>
        </LocationProvider>
      </ApiProvider>
    </SafeAreaProvider>
  );
}

/**
 * Minimal tab shell — deliberately no navigation library yet, to keep native deps small.
 * Starting a trip jumps to Navigate.
 */
function Shell() {
  const [tab, setTab] = useState<TabKey>('plan');
  const { state } = useNav();
  const { motion } = useLocation();
  useEffect(() => {
    if (state.phase === 'navigating') setTab('navigate');
  }, [state.phase]);
  // While driving a trip, the app is navigation only: no other tabs (cameras, previews,
  // facilities, sponsored places, profile editing) until the truck is confirmed parked.
  const driving =
    (state.phase === 'navigating' ||
      state.phase === 'rerouting' ||
      (state.phase === 'no-safe-route' && state.during === 'reroute')) &&
    motion !== 'parked';
  const screen = (() => {
    if (driving) return <NavigateScreen />;
    switch (tab) {
      case 'plan':
        return <PlanScreen onOpenProfiles={() => setTab('settings')} />;
      case 'navigate':
        return <NavigateScreen />;
      case 'kbyg':
        return <KnowBeforeYouGoScreen />;
      case 'facilities':
        return <FacilitiesScreen />;
      case 'reports':
        return <ReportsScreen />;
      case 'settings':
        return <ProfilesScreen />;
    }
  })();
  return (
    <>
      <StatusBar barStyle="light-content" />
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.body}>{screen}</View>
        {driving ? null : (
          <View style={styles.tabs} accessibilityRole="tablist">
            {TABS.map(t => (
              <Pressable
                key={t.key}
                accessibilityRole="tab"
                accessibilityState={{ selected: tab === t.key }}
                onPress={() => setTab(t.key)}
                style={styles.tab}
                testID={`tab-${t.key}`}
              >
                <Text
                  style={[styles.tabText, tab === t.key && styles.tabActive]}
                >
                  {t.label}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
      </SafeAreaView>
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  body: { flex: 1 },
  tabs: { flexDirection: 'row', backgroundColor: colors.surface },
  tab: {
    flex: 1,
    minHeight: touch.minTarget,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabText: { color: colors.muted, fontSize: 13, fontWeight: '600' },
  tabActive: { color: colors.accent },
});
