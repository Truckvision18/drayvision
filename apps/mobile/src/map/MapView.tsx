import React, { forwardRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Camera, Map, UserLocation, type CameraRef, type MapRef } from '@maplibre/maplibre-react-native';
import type { DriverContext, LngLat, MapViewKind, Route } from '@drayvision/shared';
import { useApi } from '../api/ApiContext';
import type { BBox, MapApi } from '../api/client';
import { config } from '../config';
import { useLocation } from '../location/LocationContext';
import { LayerToggles } from './LayerToggles';
import { MapAttribution } from './MapAttribution';
import { shownFacilityKinds, useMapLayers } from './MapLayersContext';
import { MapOverlays } from './MapOverlays';
import { useTileConfig } from './TileConfigContext';
import { useMapSession } from './useMapSession';
import { useOverlayData } from './useOverlayData';

/** Handles to the map (snapshots for sharing) and its camera (recentring) — screens import them from here, never from the SDK. */
export type { CameraRef, MapRef };

export interface MapViewProps {
  /** Which screen this map is: counted separately in map-session analytics. */
  view: MapViewKind;
  /** Route drawn just above the base roads (below every hazard / pin). */
  route?: Route | null;
  /** Follow the driver, rotating with their course (turn-by-turn). */
  followUser?: boolean;
  onLongPress?: (at: LngLat) => void;
  /** Reports the visible area (e.g. for a facility list). */
  onBoundsChange?: (bbox: BBox) => void;
  /** Show the layer switches (hidden in turn-by-turn to keep the screen glanceable). */
  showLayerToggles?: boolean;
  /**
   * Where the always-visible attribution goes. 'inline' (default): bottom-left of this map.
   * 'external': the host draws <MapAttribution> itself, somewhere the map's own chrome can't
   * cover it (Addendum v1.3: the phone layout puts it under the search / banner zone, which the
   * bottom sheet never covers). A host choosing 'external' must render it.
   */
  attribution?: 'inline' | 'external';
  /** The map camera, for recentring on the driver (the phone layout's locate button). */
  cameraRef?: React.Ref<CameraRef>;
  api?: MapApi;
  /**
   * Phase 12: the driver context for sponsored pins — what the driver is planning (a port move, a
   * facility visit). Planning map only; without a context there are no sponsored pins.
   */
  sponsoredContext?: DriverContext | null;
  /** A sponsored pin was tapped. */
  onSponsoredPress?: (listingId: string) => void;
  /** Extra native annotations (e.g. the destination pin). Always above GL layers. */
  children?: React.ReactNode;
}

/**
 * THE map. Every map in the app (plan, navigate, facility) is this component; no other
 * mapping SDK exists in the app. The style comes from OUR API's tile config (source can be
 * switched server-side), overlays are stacked in the fixed order, and attribution is always
 * on screen.
 */
export const MapView = forwardRef<MapRef, MapViewProps>(function MapView(
  {
    view,
    route = null,
    followUser = false,
    onLongPress,
    onBoundsChange,
    showLayerToggles = true,
    attribution = 'inline',
    cameraRef,
    api: apiProp,
    sponsoredContext = null,
    onSponsoredPress,
    children,
  },
  ref,
) {
  const ctxApi = useApi();
  const api = apiProp ?? ctxApi;
  const { tileConfig } = useTileConfig();
  const { permission } = useLocation();
  const { visible: chosen, kinds } = useMapLayers();
  // Driving view = navigation only: never cameras or sponsored content, whatever the toggles say.
  // Sponsored pins (Phase 12) exist only on the planning map, and only in a driver context.
  const context = view === 'plan' ? sponsoredContext : null;
  const facilityKinds = shownFacilityKinds(chosen.facilities, kinds);
  const shown = { ...chosen, facilities: facilityKinds.length > 0 };
  const visible = view === 'navigate' ? { ...shown, cameras: false, sponsored: false } : { ...shown, sponsored: shown.sponsored && context !== null };
  const [bbox, setBbox] = useState<BBox | null>(null);
  useMapSession(view, api);
  const fetched = useOverlayData(api, bbox, visible, context);

  return (
    <View style={styles.fill} testID={`map-${view}`}>
      <Map
        ref={ref}
        testID="map-view"
        style={styles.fill}
        mapStyle={tileConfig.style_url}
        logo={false}
        attribution // native (i) button too — our overlay is the always-visible one
        compass
        onLongPress={onLongPress ? (e) => onLongPress({ lng: e.nativeEvent.lngLat[0], lat: e.nativeEvent.lngLat[1] }) : undefined}
        onRegionDidChange={(e) => {
          const b = e.nativeEvent.bounds as unknown as BBox;
          setBbox(b);
          onBoundsChange?.(b);
        }}
      >
        <Camera
          {...(cameraRef ? { ref: cameraRef } : {})}
          initialViewState={{ center: config.map.initialCenter, zoom: config.map.initialZoom }}
          minZoom={config.map.minZoom}
          maxZoom={config.map.maxZoom}
          {...(followUser ? { trackUserLocation: 'course' as const } : {})}
        />
        {permission === 'granted' ? <UserLocation heading /> : null}
        <MapOverlays
          data={{ route, ...fetched }}
          visible={visible}
          anchors={tileConfig.layer_anchors}
          facilityKinds={facilityKinds}
          {...(onSponsoredPress && context ? { onSponsoredPress } : {})}
        />
        {children}
      </Map>
      {attribution === 'inline' ? <MapAttribution items={tileConfig.attribution} /> : null}
      {showLayerToggles ? <LayerToggles /> : null}
    </View>
  );
});

const styles = StyleSheet.create({ fill: { flex: 1 } });
