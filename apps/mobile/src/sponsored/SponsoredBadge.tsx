import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { SPONSORED_LABEL } from '@drayvision/shared';
import { colors, space } from '../theme';

/**
 * THE "Sponsored" label (Phase 12). The text comes from the item itself (the API's literal
 * `label`), so it can't drift from the data. Never shrinks, never truncates, the same at every
 * screen size — a sponsored item is never shown without it.
 */
export function SponsoredBadge({ label, testID = 'sponsored-label' }: { label: typeof SPONSORED_LABEL; testID?: string }) {
  return (
    <View style={styles.badge} testID={testID} accessible accessibilityRole="text" accessibilityLabel={label}>
      <Text style={styles.text}>{label}</Text>
    </View>
  );
}

export const SPONSORED_BADGE_MIN_FONT = 13;

const styles = StyleSheet.create({
  badge: {
    alignSelf: 'flex-start',
    flexShrink: 0,
    backgroundColor: colors.sponsored,
    borderRadius: 6,
    paddingHorizontal: space.sm,
    paddingVertical: 2,
  },
  text: { color: '#fff', fontSize: SPONSORED_BADGE_MIN_FONT, fontWeight: '800', letterSpacing: 0.5 },
});
