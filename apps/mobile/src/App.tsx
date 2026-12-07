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
import { StopsScreen, type StopsPreset } from './screens/StopsScreen';
import { useProfiles } from './profiles/ProfileContext';
import { TollConsentProvider } from './tolls/TollConsentContext';
import { colors, space, touch } from './theme';

const TABS = [
  { key: 'plan', label: 'Map' },
  { key: 'navigate', label: 'Navigate' },
  { key: 'kbyg', label: 'Before You Go' },
  { key: 'port', label: 'Ports' },
  { key: 'stops', label: 'Stops' },
  { key: 'reports', label: 'Reports' },
] as const;

type TabKey = (typeof TABS)[number]['key'];
/** Tabs, plus the truck profiles (opened from the "My Truck" chip in the header). */
type ScreenKey = TabKey | 'settings';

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
 * Starting a trip jumps to Navigate. The header's "My Truck" chip opens the truck profiles.
 */
function Shell() {
  const [tab, setTab] = useState<ScreenKey>('plan');
  // "Breakdown help" (Reports) opens Stops on repair / tire services, in the BREAKDOWN context.
  const [stopsPreset, setStopsPreset] = useState<StopsPreset | null>(null);
  const { state } = useNav();
  const { active } = useProfiles();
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
      case 'stops':
        return <StopsScreen preset={stopsPreset} onShowPlan={() => setTab('plan')} />;
      case 'reports':
        return (
          <ReportsScreen
            onBreakdownHelp={() => {
              setStopsPreset((p) => ({ kind: 'REPAIR', context: 'BREAKDOWN', nonce: (p?.nonce ?? 0) + 1 }));
              setTab('stops');
            }}
          />
        );
      case 'settings':
        return <ProfilesScreen />;
    }
  })();
  return (
    <>
      <StatusBar barStyle="light-content" />
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        {driving ? null : (
          <View style={styles.header} testID="app-header">
            <Text style={styles.brand}>DrayVision</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={active ? `My Truck: ${active.name}` : 'My Truck: no truck profile yet'}
              accessibilityState={{ selected: tab === 'settings' }}
              onPress={() => setTab('settings')}
              style={[styles.truckChip, tab === 'settings' && styles.truckChipActive]}
              testID="my-truck-chip"
            >
              <Text style={styles.truckChipText}>My Truck</Text>
            </Pressable>
          </View>
        )}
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
                  numberOfLines={2}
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
  tabText: { color: colors.muted, fontSize: 13, fontWeight: '600', textAlign: 'center' },
  tabActive: { color: colors.accent },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    backgroundColor: colors.bg,
  },
  brand: { color: colors.text, fontSize: 18, fontWeight: '800' },
  truckChip: {
    minHeight: 44,
    paddingHorizontal: space.md,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: colors.muted,
    backgroundColor: colors.surface,
    justifyContent: 'center',
  },
  truckChipActive: { borderColor: colors.accent },
  truckChipText: { color: colors.text, fontSize: 15, fontWeight: '700' },
});
