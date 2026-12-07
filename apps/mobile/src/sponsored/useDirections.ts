import { useCallback } from 'react';
import type { LngLat } from '@drayvision/shared';
import { useNav } from '../navigation/NavContext';
import { useDestination } from '../preview/DestinationContext';
import { useProfiles } from '../profiles/ProfileContext';

/**
 * "Directions" from the stops directory or a sponsored listing (Phase 12): a place that is one
 * of our facilities goes through Preview Destination (its VERIFIED truck entrance, Phase 9);
 * any other place becomes a plain destination point. Either way the route is truck-routed and
 * safety-validated like every other route — a sponsored place gets no special treatment.
 */
export function useDirections(): (place: { facilityId: string | null; location: LngLat }) => void {
  const { dispatch } = useNav();
  const destination = useDestination();
  const { completeness } = useProfiles();
  return useCallback(
    (place) => {
      if (place.facilityId) {
        void destination.previewFacility(place.facilityId);
        return;
      }
      destination.clear();
      dispatch({ type: 'SET_DESTINATION', destination: place.location });
      if (completeness?.complete === true) dispatch({ type: 'PLAN' });
    },
    [destination, dispatch, completeness?.complete],
  );
}
