import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { Maneuver, ManeuverType } from '@drayvision/shared';
import { formatDistance } from '../navigation/format';
import { colors, space } from '../theme';

const ARROWS: Partial<Record<ManeuverType, string>> = {
  left: '←',
  'sharp-left': '↰',
  'slight-left': '↖',
  right: '→',
  'sharp-right': '↱',
  'slight-right': '↗',
  uturn: '↶',
  'keep-left': '↖',
  'keep-right': '↗',
  'exit-left': '↖',
  'exit-right': '↗',
  arrive: '◎',
  'roundabout-enter': '↻',
};

/** The arrow drawn for a maneuver (straight on when there is no better one). */
export const maneuverArrow = (type: ManeuverType): string => ARROWS[type] ?? '↑';

/** Big, glanceable next-maneuver banner: arrow, distance, instruction. */
export function ManeuverBanner({ maneuver, distanceM }: { maneuver: Maneuver; distanceM: number }) {
  return (
    <View style={styles.banner} testID="maneuver-banner" accessibilityLiveRegion="polite">
      <Text style={styles.arrow}>{maneuverArrow(maneuver.type)}</Text>
      <View style={styles.text}>
        <Text style={styles.distance}>{formatDistance(distanceM)}</Text>
        <Text style={styles.instruction} numberOfLines={2}>
          {maneuver.instruction}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Navy, like the phone layout's turn banner (Addendum v1.3 rule 2).
  banner: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.navy, padding: space.md },
  arrow: { color: '#fff', fontSize: 48, width: 64, textAlign: 'center' },
  text: { flex: 1 },
  distance: { color: '#fff', fontSize: 30, fontWeight: '800' },
  instruction: { color: colors.text, fontSize: 18 },
});
