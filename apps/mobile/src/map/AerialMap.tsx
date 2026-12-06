import type { LngLat } from '@drayvision/shared';
import { Camera, Map, Marker } from '@maplibre/maplibre-react-native';
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { colors } from '../theme';

/**
 * A small aerial (satellite) map around one point — the destination preview's aerial view
 * (Phase 9). The style comes from our API (the tile provider's licensed satellite style); the
 * SDK stays inside src/map/ like every other map.
 */
export function AerialMap({ styleUrl, center, zoom }: { styleUrl: string; center: LngLat; zoom: number }) {
  return (
    <View style={styles.frame}>
      <Map testID="aerial-map" style={styles.fill} mapStyle={styleUrl} logo={false} attribution>
        <Camera initialViewState={{ center: [center.lng, center.lat], zoom }} />
        <Marker id="aerial-target" lngLat={[center.lng, center.lat]}>
          <View style={styles.pin} accessibilityLabel="Navigation target" />
        </Marker>
      </Map>
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { width: '100%', aspectRatio: 4 / 3, borderRadius: 8, overflow: 'hidden' },
  fill: { flex: 1 },
  pin: { width: 22, height: 22, borderRadius: 11, backgroundColor: colors.accent, borderWidth: 3, borderColor: '#fff' },
});
