import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { TollLine } from '../components/TollLine';
import { useNav } from '../navigation/NavContext';
import { activeRoute } from '../navigation/navState';
import { useTollConsent } from '../tolls/TollConsentContext';
import { colors, space } from '../theme';

/**
 * Know Before You Go — the full screen lands in Phase 9 (entrance, imagery, conditions,
 * cameras). Phase 6 adds the trip's toll estimate, labelled as an estimate with its time.
 */
export function KnowBeforeYouGoScreen() {
  const { state } = useNav();
  const { consent } = useTollConsent();
  const route = activeRoute(state);
  return (
    <View style={styles.fill} testID="screen-KnowBeforeYouGo">
      {route ? (
        <View style={styles.section} testID="kbyg-tolls">
          <Text style={styles.h2}>Tolls</Text>
          <TollLine toll={route.toll} consent={consent} />
          {route.toll.status === 'NOT_REQUESTED' && consent !== 'declined' ? <Text style={styles.muted}>Turn on toll estimates on the Trucks tab.</Text> : null}
          <Text style={styles.muted}>An estimate, not a guaranteed charge: the agency, vehicle class and how you pay decide the actual toll.</Text>
        </View>
      ) : null}
      <Text style={styles.text}>Approach previews and cameras arrive in Phases 8–9.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg, padding: space.lg, justifyContent: 'center' },
  section: { backgroundColor: colors.surface, borderRadius: 12, padding: space.md, marginBottom: space.lg },
  h2: { color: colors.text, fontSize: 18, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 14, marginTop: space.xs },
  text: { color: colors.muted, fontSize: 17, textAlign: 'center' },
});
