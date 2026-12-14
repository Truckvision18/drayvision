import type { AerialView } from '@drayvision/shared';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { AerialMap } from '../map/AerialMap';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space } from '../theme';

/** Aerial / satellite view around the navigation target (tile provider's licensed satellite style). Parked-only. */
export function AerialPreview({ aerial }: { aerial: AerialView }) {
  return (
    <ParkedOnly surface="previews">
      {aerial.status !== 'OK' || !aerial.style_url || !aerial.center ? (
        <Text style={styles.muted} testID="aerial-message">
          {aerial.message}
        </Text>
      ) : (
        <View testID="aerial-view">
          <AerialMap styleUrl={aerial.style_url} center={aerial.center} zoom={aerial.zoom} />
          <Text style={styles.attribution} testID="aerial-attribution">
            {aerial.attribution}
          </Text>
        </View>
      )}
    </ParkedOnly>
  );
}

const styles = StyleSheet.create({
  attribution: { color: colors.muted, fontSize: 13, marginTop: space.xs },
  muted: { color: colors.muted, fontSize: 15 },
});
