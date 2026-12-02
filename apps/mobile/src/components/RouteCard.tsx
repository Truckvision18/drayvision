import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { metresToMiles, type Route } from '@drayvision/shared';
import { useTollConsent } from '../tolls/TollConsentContext';
import { colors, space, touch } from '../theme';
import { TollLine } from './TollLine';
import { trafficLine } from './TrafficBanner';

const statusColor = { PASS: colors.ok, PASS_WITH_WARNINGS: colors.warn, REJECT: colors.danger } as const;
/** Plain words for drivers. A REJECTed route never reaches a card. */
const statusLabel = { PASS: 'Checked', PASS_WITH_WARNINGS: 'Checked · cautions', REJECT: 'Not safe' } as const;

export function RouteCard({ route, selected, onPress }: { route: Route; selected?: boolean; onPress?: () => void }) {
  const miles = metresToMiles(route.distance_m).toFixed(1);
  const mins = Math.round(route.duration_s / 60);
  const v = route.safety_result;
  const { consent } = useTollConsent();
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={[styles.card, selected && styles.selected]} testID={`route-card-${route.route_id}`}>
      <View style={styles.row}>
        <Text style={styles.title}>{mins} min · {miles} mi</Text>
        <Text style={[styles.badge, { color: statusColor[v.status] }]} testID="route-status">
          {statusLabel[v.status]}
        </Text>
      </View>
      {/* PASS_WITH_WARNINGS: the known, non-critical issues are listed for the driver. */}
      {v.warnings.slice(0, 3).map((w) => (
        <Text key={w.hazard_id} style={styles.sub} testID="route-warning">
          ⚠ {w.reason}
        </Text>
      ))}
      {v.warnings.length > 3 ? <Text style={styles.sub}>+{v.warnings.length - 3} more cautions</Text> : null}
      <TollLine toll={route.toll} consent={consent} />
      {/* Live traffic on this route (planning view), each with its source time. */}
      {route.traffic_on_route.slice(0, 2).map((t) => (
        <Text key={t.item.id} style={[styles.sub, t.severe && styles.severe]} testID="route-traffic">
          {t.severe ? '⚠ ' : ''}
          {trafficLine(t.item)}
        </Text>
      ))}
      {route.traffic_on_route.length > 2 ? <Text style={styles.sub}>+{route.traffic_on_route.length - 2} more traffic reports</Text> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surface, padding: space.md, borderRadius: 12, minHeight: touch.minTarget, marginBottom: space.sm },
  selected: { borderWidth: 2, borderColor: colors.accent },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  title: { color: colors.text, fontSize: 20, fontWeight: '700' },
  badge: { fontSize: 14, fontWeight: '700' },
  sub: { color: colors.muted, marginTop: space.xs, fontSize: 15 },
  severe: { color: colors.danger, fontWeight: '700' },
});
