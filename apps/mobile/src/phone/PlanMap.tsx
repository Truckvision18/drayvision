import React, { forwardRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { DestinationPin } from '../map/DestinationPin';
import { MapView, type CameraRef, type MapRef } from '../map/MapView';
import { useNav } from '../navigation/NavContext';
import { activeRoute } from '../navigation/navState';
import type { DriverContext } from '@drayvision/shared';

/**
 * The full-screen map under everything else (Addendum v1.3 rule 2). Long-press drops a
 * destination; the selected route and the toggled layers are drawn; sponsored pins (parked only,
 * labelled) appear while a facility is being previewed. Its attribution is drawn by the phone
 * layout under the banner zone, where the sheet can never cover it.
 */
export const PlanMap = forwardRef<
  MapRef,
  {
    cameraRef: React.Ref<CameraRef>;
    sponsoredContext: DriverContext | null;
    onSponsoredPress: (listingId: string) => void;
  }
>(function PlanMap({ cameraRef, sponsoredContext, onSponsoredPress }, ref) {
  const { state, dispatch } = useNav();
  return (
    <View style={StyleSheet.absoluteFill} testID="plan-screen">
      <MapView
        ref={ref}
        view="plan"
        route={activeRoute(state)}
        attribution="external"
        showLayerToggles={false}
        cameraRef={cameraRef}
        onLongPress={(at) => dispatch({ type: 'SET_DESTINATION', destination: at })}
        sponsoredContext={sponsoredContext}
        onSponsoredPress={onSponsoredPress}
      >
        {state.destination ? <DestinationPin at={state.destination} /> : null}
      </MapView>
    </View>
  );
});
