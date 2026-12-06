import type { LngLat } from '@drayvision/shared';
import { Camera, Map, Marker } from '@maplibre/maplibre-react-native';
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useApi } from '../api/ApiContext';
import { colors } from '../theme';
import { MapAttribution } from './MapAttribution';
import { useTileConfig } from './TileConfigContext';
import { useMapSession } from './useMapSession';

/**
 * Mark where trucks actually enter (Phase 10). A small map centred on the facility (or the driver);
 * tapping it moves the pin. Like every map, the SDK stays inside src/map/, the style comes from
 * our API's tile config, attribution is always on screen, and the session is counted as a
 * facility map.
 */
export function PinPicker({ center, pin, onChange }: { center: LngLat; pin: LngLat | null; onChange: (at: LngLat) => void }) {
  const api = useApi();
  const { tileConfig } = useTileConfig();
  useMapSession('facility', api);
  return (
    <View style={styles.frame} testID="pin-picker">
      <Map
        testID="pin-picker-map"
        style={styles.fill}
        mapStyle={tileConfig.style_url}
        logo={false}
        attribution
        onPress={(e) => onChange({ lng: e.nativeEvent.lngLat[0], lat: e.nativeEvent.lngLat[1] })}
      >
        <Camera initialViewState={{ center: [center.lng, center.lat], zoom: 17 }} />
        {pin ? (
          <Marker id="entrance-pin" lngLat={[pin.lng, pin.lat]}>
            <View style={styles.pin} accessibilityLabel="Truck entrance pin" testID="entrance-pin" />
          </Marker>
        ) : null}
      </Map>
      <MapAttribution items={tileConfig.attribution} />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { width: '100%', aspectRatio: 4 / 3, borderRadius: 8, overflow: 'hidden' },
  fill: { flex: 1 },
  pin: { width: 24, height: 24, borderRadius: 12, backgroundColor: colors.ok, borderWidth: 3, borderColor: '#fff' },
});
