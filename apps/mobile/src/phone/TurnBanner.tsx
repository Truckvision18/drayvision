import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { Route } from '@drayvision/shared';
import { maneuverArrow } from '../components/ManeuverBanner';
import { formatDistance } from '../navigation/format';
import { colors } from '../theme';
import type { Frame } from './layout';

/**
 * The navy turn banner under the search pill (Addendum v1.3 rule 2): the selected route's first
 * turn, so the driver sees how the trip starts before pressing GO. Not a button — nothing in the
 * top third except search and the Parked/Driving toggle is tappable (rule 7). Shown only when
 * there is a route; turn-by-turn guidance has its own banner.
 */
export function TurnBanner({ frame, route }: { frame: Frame; route: Route }) {
  const ms = route.maneuvers;
  if (ms.length === 0) return null;
  const next = ms[Math.min(1, ms.length - 1)]!;
  const distance = formatDistance(ms.length > 1 ? ms[0]!.distance_m : 0);
  return (
    <View
      style={[styles.banner, { left: frame.x, top: frame.y, width: frame.width, height: frame.height }]}
      pointerEvents="none"
      accessible
      accessibilityRole="text"
      accessibilityLabel={`First turn, in ${distance}: ${next.instruction}`}
      testID="turn-banner"
    >
      <Text style={styles.arrow}>{maneuverArrow(next.type)}</Text>
      <View style={styles.text}>
        <Text style={styles.distance} numberOfLines={1}>
          In {distance}
        </Text>
        <Text style={styles.instruction} numberOfLines={1}>
          {next.instruction}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    borderRadius: 18,
    backgroundColor: colors.navy,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.18)',
  },
  arrow: { color: '#fff', fontSize: 30, width: 36, textAlign: 'center' },
  text: { flex: 1 },
  distance: { color: '#fff', fontSize: 18, fontWeight: '800' },
  instruction: { color: colors.text, fontSize: 15 },
});
