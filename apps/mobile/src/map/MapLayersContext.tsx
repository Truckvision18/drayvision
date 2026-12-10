import React, { createContext, useContext, useMemo, useState } from 'react';
import { FacilityKindSchema, type FacilityKind, type ToggleableLayer } from '@drayvision/shared';
import { config } from '../config';
import { useParkedGate } from '../safety/parkedGate';

export type LayerToggles = Record<ToggleableLayer, boolean>;

/**
 * Addendum v1.3: the Parking and Scales map buttons. Truck parking and scales are facilities
 * (kinds TRUCK_PARKING and SCALE) drawn by the facilities layer; these switches choose which
 * kinds it draws. The facilities switch covers every other kind.
 */
export type KindToggles = { parking: boolean; scales: boolean };
export type KindLayer = keyof KindToggles;

/** Facility kinds the facilities layer draws for these switches. */
export function shownFacilityKinds(facilitiesOn: boolean, kinds: KindToggles): FacilityKind[] {
  return FacilityKindSchema.options.filter((k) => (k === 'TRUCK_PARKING' ? kinds.parking : k === 'SCALE' ? kinds.scales : facilitiesOn));
}

interface MapLayersValue {
  /** What the driver switched on. */
  toggles: LayerToggles;
  setLayer(layer: ToggleableLayer, on: boolean): void;
  kinds: KindToggles;
  setKind(kind: KindLayer, on: boolean): void;
  /** What is actually drawn: toggles minus anything the motion gate forbids right now. */
  visible: LayerToggles;
  /** Layers that exist but can't be shown right now, with why. */
  blocked: Partial<Record<ToggleableLayer, string>>;
}

const Ctx = createContext<MapLayersValue | null>(null);

export function useMapLayers(): MapLayersValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useMapLayers must be used inside <MapLayersProvider>');
  return v;
}

/** One set of layer toggles for every map in the app (plan, navigate, facility). */
export function MapLayersProvider({ children }: { children: React.ReactNode }) {
  const [toggles, setToggles] = useState<LayerToggles>({ ...config.map.defaultLayers });
  const [kinds, setKinds] = useState<KindToggles>({ ...config.map.defaultKindLayers });
  // The shared parked gate (Phase 8): cameras and sponsored places are parked-only. While
  // locked they are neither drawn nor fetched.
  const cameras = useParkedGate('cameras').open;
  const sponsored = useParkedGate('sponsored').open;
  const value = useMemo<MapLayersValue>(() => {
    const blocked: MapLayersValue['blocked'] = { ...(cameras ? {} : { cameras: 'Parked only' }), ...(sponsored ? {} : { sponsored: 'Parked only' }) };
    const visible: LayerToggles = { ...toggles, cameras: toggles.cameras && cameras, sponsored: toggles.sponsored && sponsored };
    return {
      toggles,
      visible,
      blocked,
      kinds,
      setLayer: (layer, on) => setToggles((t) => ({ ...t, [layer]: on })),
      setKind: (kind, on) => setKinds((k) => ({ ...k, [kind]: on })),
    };
  }, [toggles, kinds, cameras, sponsored]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
