import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { RouteCameras } from '../cameras/RouteCameras';
import { TollLine } from '../components/TollLine';
import { useNav } from '../navigation/NavContext';
import { activeRoute } from '../navigation/navState';
import { useTollConsent } from '../tolls/TollConsentContext';
import { colors, space } from '../theme';

/**
 * Know Before You Go. The full screen lands in Phase 9 (entrance, imagery, conditions). Phase 6
 * added the trip's toll estimate, labelled as an estimate with its time. Phase 8 adds the traffic
 * cameras ahead on the route, which are parked-only through the shared gate. The screen itself
 * isn't reachable while a trip is moving: the app is navigation only then.
 */
export function KnowBeforeYouGoScreen() {
  const { state } = useNav();
  const { consent } = useTollConsent();
  const route = activeRoute(state);
  const alongM = state.phase === 'navigating' ? (state.progress?.alongM ?? 0) : 0;
  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="screen-KnowBeforeYouGo">
      {route ? (
        <>
          <View style={styles.section} testID="kbyg-tolls">
            <Text style={styles.h2}>Tolls</Text>
            <TollLine toll={route.toll} consent={consent} />
            {route.toll.status === 'NOT_REQUESTED' && consent !== 'declined' ? <Text style={styles.muted}>Turn on toll estimates on the Trucks tab.</Text> : null}
            <Text style={styles.muted}>An estimate, not a guaranteed charge: the agency, vehicle class and how you pay decide the actual toll.</Text>
          </View>
          <View style={styles.section} testID="kbyg-cameras">
            <Text style={styles.h2}>Traffic cameras ahead</Text>
            <RouteCameras route={route} fromAlongM={alongM} />
          </View>
        </>
      ) : (
        <Text style={styles.text}>Plan a route to see its tolls and the traffic cameras along it.</Text>
      )}
      <Text style={styles.muted}>Destination previews arrive in Phase 9.</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.lg, gap: space.lg },
  section: { backgroundColor: colors.surface, borderRadius: 12, padding: space.md },
  h2: { color: colors.text, fontSize: 18, fontWeight: '700', marginBottom: space.xs },
  muted: { color: colors.muted, fontSize: 14, marginTop: space.xs },
  text: { color: colors.muted, fontSize: 17, textAlign: 'center' },
});
