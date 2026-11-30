import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { TollProviderInfo } from '@drayvision/shared';
import type { DrayVisionApi } from '../api/client';
import type { KeyValueStore } from '../profiles/ProfileContext';

/**
 * Toll estimates are OPT-IN (Phase 6). To estimate tolls our API sends the planned route,
 * departure time and truck details to a toll provider (named by the server: GET /tolls/provider);
 * the provider's terms require that we disclose this and let drivers opt out. Until the driver
 * says yes, no route request asks for tolls — so nothing about their trip is shared for pricing.
 */
export type TollConsent = 'unknown' | 'granted' | 'declined';

const KEY = 'drayvision.tolls.consent.v1';

interface Value {
  consent: TollConsent;
  provider: TollProviderInfo | null;
  setConsent: (granted: boolean) => void;
}

const Ctx = createContext<Value>({ consent: 'unknown', provider: null, setConsent: () => undefined });

export function TollConsentProvider({ api, store, children }: { api: DrayVisionApi; store: KeyValueStore; children: React.ReactNode }) {
  const [consent, setState] = useState<TollConsent>('unknown');
  const [provider, setProvider] = useState<TollProviderInfo | null>(null);
  useEffect(() => {
    let live = true;
    store.getItem(KEY).then(
      (v) => {
        if (live && (v === 'granted' || v === 'declined')) setState(v);
      },
      () => undefined,
    );
    api.tollProvider().then(
      (p) => {
        if (live) setProvider(p);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api, store]);
  const setConsent = useCallback(
    (granted: boolean) => {
      const v: TollConsent = granted ? 'granted' : 'declined';
      setState(v);
      void store.setItem(KEY, v).catch(() => undefined);
    },
    [store],
  );
  return <Ctx.Provider value={{ consent, provider, setConsent }}>{children}</Ctx.Provider>;
}

export const useTollConsent = (): Value => useContext(Ctx);

/** The disclosure shown before a driver opts in. */
export function disclosure(provider: TollProviderInfo | null): string {
  const who = provider?.display_name ?? 'our toll-estimate provider';
  const what = provider?.shares.join(', ') ?? 'your planned route, departure time and truck details';
  return `To estimate tolls, DrayVision sends ${who}: ${what}. Estimates are not guaranteed charges. You can turn this off any time on the Trucks tab.`;
}
