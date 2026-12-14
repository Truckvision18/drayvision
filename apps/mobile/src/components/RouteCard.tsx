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

/**
 * One route option. Addendum v1.3: with `option`, the card leads with the plain-word name and its
 * reason ("Best for your truck — No cautions, and the quickest") and the numbers sit beside it.
 */
export function RouteCard({ route, selected, onPress, option }: { route: Route; selected?: boolean; onPress?: () => void; option?: { name: string; reason: string } }) {
  const miles = metresToMiles(route.distance_m).toFixed(1);
  const mins = Math.round(route.duration_s / 60);
  const v = route.safety_result;
  const { consent } = useTollConsent();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: Boolean(selected) }}
      onPress={onPress}
      style={[styles.card, selected && styles.selected]}
      testID={`route-card-${route.route_id}`}
    >
      {option ? (
        <View style={styles.row}>
          <View style={styles.optionText}>
            <Text style={styles.optionName} testID="route-option-name">
              {option.name}
            </Text>
            <Text style={styles.optionReason} numberOfLines={2}>
              {option.reason}
            </Text>
          </View>
          <Text style={styles.optionNumbers}>
            {mins} min · {miles} mi
          </Text>
        </View>
      ) : null}
      <View style={styles.row}>
        {option ? <View /> : <Text style={styles.title}>{mins} min · {miles} mi</Text>}
        <Text style={[styles.badge, { color: statusColor[v.status] }]} testID="route-status">
          {statusLabel[v.status]}
        </Text>
      </View>
      {/* Phase 14: planned and checked, but not cleared for turn-by-turn guidance. */}
      {route.guidance.mode === 'PLANNING_ONLY' ? (
        <Text style={styles.planningOnly} testID="route-planning-only">
          Planning only — no turn-by-turn
        </Text>
      ) : null}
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
  optionText: { flexShrink: 1, paddingRight: space.sm },
  optionName: { color: colors.text, fontSize: 17, fontWeight: '800' },
  optionReason: { color: colors.muted, fontSize: 13, marginTop: 2 },
  optionNumbers: { color: colors.text, fontSize: 15, fontWeight: '700' },
  badge: { fontSize: 14, fontWeight: '700' },
  planningOnly: { color: colors.warn, fontSize: 14, fontWeight: '700', marginTop: 2 },
  sub: { color: colors.muted, marginTop: space.xs, fontSize: 15 },
  severe: { color: colors.danger, fontWeight: '700' },
});
