import type { DestinationPreview } from '@drayvision/shared';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useApi } from '../api/ApiContext';
import { useNav } from '../navigation/NavContext';
import { useProfiles } from '../profiles/ProfileContext';

type Status = 'idle' | 'loading' | 'ready' | 'error';

interface DestinationValue {
  preview: DestinationPreview | null;
  status: Status;
  error: string | null;
  /**
   * Preview Destination (Phase 9): load the facility's preview and aim navigation at its target —
   * the VERIFIED truck entrance, or (said plainly) the address point. Then plan the route, so the
   * Know Before You Go screen has the whole trip picture. With `moveId` (Phase 11, a port
   * terminal), the preview is for that move: the target is the move's verified gate and the
   * preview carries the terminal's wait estimate and the move's process.
   */
  previewFacility(facilityId: string, opts?: { moveId?: string | null }): Promise<void>;
  /**
   * Reload the current preview (e.g. after a contribution changed the entrance under review).
   * Re-aims and re-plans only if the navigation target moved.
   */
  refresh(): Promise<void>;
  clear(): void;
}

const Ctx = createContext<DestinationValue | null>(null);

export function DestinationProvider({ children }: { children: React.ReactNode }) {
  const api = useApi();
  const { state, dispatch } = useNav();
  const { completeness } = useProfiles();
  const [preview, setPreview] = useState<DestinationPreview | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState<string | null>(null);

  const previewFacility = useCallback(
    async (facilityId: string, opts: { moveId?: string | null } = {}) => {
      setStatus('loading');
      setError(null);
      try {
        const p = await api.facilityPreview(facilityId, { moveId: opts.moveId ?? null });
        setPreview(p);
        setStatus('ready');
        if (p.target.coords) {
          dispatch({ type: 'SET_DESTINATION', destination: p.target.coords });
          if (completeness?.complete === true) dispatch({ type: 'PLAN' });
        }
      } catch (e) {
        setStatus('error');
        setError(e instanceof Error ? e.message : 'Could not load the preview');
      }
    },
    [api, dispatch, completeness?.complete],
  );

  const refresh = useCallback(async () => {
    if (!preview) return;
    try {
      const p = await api.facilityPreview(preview.facility.id, { moveId: preview.port?.move?.id ?? null });
      setPreview(p);
      const before = preview.target.coords;
      const after = p.target.coords;
      if (after && (!before || before.lng !== after.lng || before.lat !== after.lat)) {
        dispatch({ type: 'SET_DESTINATION', destination: after });
        if (completeness?.complete === true) dispatch({ type: 'PLAN' });
      }
    } catch {
      // Keep showing the preview we have; the next manual preview will retry.
    }
  }, [api, preview, dispatch, completeness?.complete]);

  const clear = useCallback(() => {
    setPreview(null);
    setStatus('idle');
    setError(null);
  }, []);

  // A destination set elsewhere (long-press on the map) is not this facility: drop the stale preview.
  const dest = state.destination;
  useEffect(() => {
    const t = preview?.target.coords;
    if (!preview || !t) return;
    if (dest && (dest.lng !== t.lng || dest.lat !== t.lat)) clear();
  }, [dest, preview, clear]);

  const value = useMemo(() => ({ preview, status, error, previewFacility, refresh, clear }), [preview, status, error, previewFacility, refresh, clear]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDestination(): DestinationValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useDestination must be used inside <DestinationProvider>');
  return v;
}
