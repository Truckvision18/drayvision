import React, { useEffect, useState } from 'react';
import { Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { ApiProvider } from './api/ApiContext';
import { api as defaultApi, type DrayVisionApi } from './api/client';
import { LocationProvider, type LocationSource } from './location/LocationContext';
import { NavProvider, useNav } from './navigation/NavContext';
import { useNavigationOnly } from './safety/parkedGate';
import type { Speaker } from './navigation/voice';
import { MapLayersProvider } from './map/MapLayersContext';
import { TileConfigProvider } from './map/TileConfigContext';
import {
  deviceStore,
  ProfileProvider,
  type KeyValueStore,
} from './profiles/ProfileContext';
import { KnowBeforeYouGoScreen } from './screens/KnowBeforeYouGoScreen';
import { DestinationProvider } from './preview/DestinationContext';
import { NavigateScreen } from './screens/NavigateScreen';
import { PortScreen } from './screens/PortScreen';
import { PortTrackingProvider } from './port/PortTrackingContext';
import { PlanScreen } from './screens/PlanScreen';
import { ProfilesScreen } from './screens/ProfilesScreen';
import { ReportsScreen } from './screens/ReportsScreen';
import { TollConsentProvider } from './tolls/TollConsentContext';
import { colors, touch } from './theme';

const TABS = [
  { key: 'plan', label: 'Plan' },
  { key: 'navigate', label: 'Navigate' },
  { key: 'kbyg', label: 'Know Before' },
  { key: 'port', label: 'Port' },
  { key: 'reports', label: 'Reports' },
  { key: 'settings', label: 'Trucks' },
] as const;

type TabKey = (typeof TABS)[number]['key'];

/**
 * App shell. One GPS feed (LocationProvider → also drives the parked/moving gate), the
 * account's truck profiles (ProfileProvider: server-backed, cached on device), the server's
 * tile configuration + one set of map layer toggles for every map, and one navigation state
 * (NavProvider, which always routes for the active profile), plus the driver's opt-in port
 * wait sharing (PortTrackingProvider, Phase 11) — one session at a time, stoppable anywhere.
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
  useEffect(() => {
    if (state.phase === 'navigating') setTab('navigate');
  }, [state.phase]);
  // The shared parked gate: while a navigation session is active and the truck isn't confirmed
  // parked, the app is navigation only. Cameras, previews, facilities, sponsored places and
  // profile editing are all replaced by the navigation UI.
  const driving = useNavigationOnly();
  const screen = (() => {
    if (driving) return <NavigateScreen />;
    switch (tab) {
      case 'plan':
        return <PlanScreen onOpenProfiles={() => setTab('settings')} />;
      case 'navigate':
        return <NavigateScreen />;
      case 'kbyg':
        return <KnowBeforeYouGoScreen />;
      case 'port':
        return <PortScreen onOpenKbyg={() => setTab('kbyg')} />;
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
