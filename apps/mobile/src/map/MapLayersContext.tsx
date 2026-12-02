import React, { createContext, useContext, useState } from 'react';
import type { ToggleableLayer } from '@drayvision/shared';
import { config } from '../config';
import { useParkedGate } from '../safety/parkedGate';

export type LayerToggles = Record<ToggleableLayer, boolean>;

interface MapLayersValue {
  /** What the driver switched on. */
  toggles: LayerToggles;
  setLayer(layer: ToggleableLayer, on: boolean): void;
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
  // The shared parked gate (Phase 8): cameras and sponsored places are parked-only. While
  // locked they are neither drawn nor fetched.
  const cameras = useParkedGate('cameras').open;
  const sponsored = useParkedGate('sponsored').open;
  const blocked: MapLayersValue['blocked'] = { ...(cameras ? {} : { cameras: 'Parked only' }), ...(sponsored ? {} : { sponsored: 'Parked only' }) };
  const visible: LayerToggles = { ...toggles, cameras: toggles.cameras && cameras, sponsored: toggles.sponsored && sponsored };
  return (
    <Ctx.Provider value={{ toggles, visible, blocked, setLayer: (layer, on) => setToggles((t) => ({ ...t, [layer]: on })) }}>{children}</Ctx.Provider>
  );
}
