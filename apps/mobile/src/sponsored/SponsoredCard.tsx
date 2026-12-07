import React from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { SponsoredListing } from '@drayvision/shared';
import { formatDistance } from '../navigation/format';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space, touch } from '../theme';
import { SponsoredBadge } from './SponsoredBadge';

/** Below this width (most phones in portrait) the card stacks the label above the name. */
export const COMPACT_WIDTH = 400;

/**
 * One sponsored listing in a list (the stops directory) — visually unlike an organic result
 * (sponsored colour, its own border) and always carrying the "Sponsored" label and why it's
 * shown. Parked / planning surfaces only.
 */
export function SponsoredCard({ listing, distanceM, onOpen }: { listing: SponsoredListing; distanceM: number | null; onOpen: (l: SponsoredListing) => void }) {
  const { width } = useWindowDimensions();
  const compact = width < COMPACT_WIDTH;
  return (
    <ParkedOnly surface="sponsored" fallback={null}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${listing.label}: ${listing.business_name}`}
        onPress={() => onOpen(listing)}
        style={styles.card}
        testID={`sponsored-item-${listing.id}`}
      >
        <View style={compact ? styles.stack : styles.row} testID={`sponsored-head-${listing.id}`}>
          <SponsoredBadge label={listing.label} testID={`sponsored-label-${listing.id}`} />
          <Text style={styles.name} numberOfLines={2}>
            {listing.business_name}
          </Text>
        </View>
        <Text style={styles.why}>{listing.why}</Text>
        <Text style={styles.meta}>{[distanceM !== null ? formatDistance(distanceM) : null, listing.address].filter(Boolean).join(' · ')}</Text>
      </Pressable>
    </ParkedOnly>
  );
}

const styles = StyleSheet.create({
  card: {
    minHeight: touch.minTarget,
    backgroundColor: colors.surface,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: colors.sponsored,
    padding: space.sm,
    gap: space.xs,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  stack: { flexDirection: 'column', alignItems: 'flex-start', gap: space.xs },
  name: { color: colors.text, fontSize: 17, fontWeight: '700', flexShrink: 1 },
  why: { color: colors.sponsored, fontSize: 14 },
  meta: { color: colors.muted, fontSize: 14 },
});
