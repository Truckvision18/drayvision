import type { DestinationMatch, DestinationResolveResponse } from '@drayvision/shared';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useApi } from '../api/ApiContext';
import { useDestination } from '../preview/DestinationContext';

export interface DestinationSearchState {
  query: string;
  setQuery: (q: string) => void;
  /** Ask our API to resolve the typed address / facility name (Phase 9 resolution, never a vendor). */
  submit: () => void;
  busy: boolean;
  result: DestinationResolveResponse | null;
  error: string | null;
  /**
   * Preview that facility: navigation is aimed at its verified truck entrance (or, said plainly,
   * the address point) and the route is planned for the active truck.
   */
  pick: (m: DestinationMatch) => void;
  clear: () => void;
}

/** Minimum characters before a search is sent. */
export const MIN_QUERY = 3;

/**
 * The search pill's state (Addendum v1.3 rule 2): the same Phase 9 flow as Before You Go —
 * type → pick the facility → preview — so a destination found here is the facility's truck
 * entrance, not a geocoded street address. Only the latest search's answer is shown.
 */
export function useDestinationSearch(onPicked?: (m: DestinationMatch) => void): DestinationSearchState {
  const api = useApi();
  const { previewFacility } = useDestination();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DestinationResolveResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const submit = useCallback(() => {
    const q = query.trim();
    if (q.length < MIN_QUERY) return;
    const n = ++latest.current;
    setBusy(true);
    setError(null);
    api.resolveDestination(q).then(
      (r) => {
        if (n !== latest.current) return;
        setResult(r);
        setBusy(false);
      },
      (e: unknown) => {
        if (n !== latest.current) return;
        setResult(null);
        setError(e instanceof Error ? e.message : 'Search failed — try again.');
        setBusy(false);
      },
    );
  }, [api, query]);

  const clear = useCallback(() => {
    latest.current++;
    setResult(null);
    setError(null);
    setBusy(false);
  }, []);

  const pick = useCallback(
    (m: DestinationMatch) => {
      clear();
      setQuery(m.name);
      void previewFacility(m.facility_id);
      onPicked?.(m);
    },
    [clear, previewFacility, onPicked],
  );

  return useMemo(() => ({ query, setQuery, submit, busy, result, error, pick, clear }), [query, submit, busy, result, error, pick, clear]);
}
