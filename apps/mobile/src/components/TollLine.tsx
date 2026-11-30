import React from 'react';
import { StyleSheet, Text } from 'react-native';
import type { RouteToll } from '@drayvision/shared';
import { formatClock } from '../navigation/format';
import type { TollConsent } from '../tolls/TollConsentContext';
import { colors } from '../theme';

const money = (n: number) => `$${n.toFixed(2)}`;
const passName = (n: string) => n.split('_').join('-');

/**
 * The toll line on a route (Phase 6 display rules): always labelled an ESTIMATE with the time it
 * was computed — never a guaranteed charge, never a reused estimate without its timestamp — or
 * "Toll estimate unavailable" when the provider couldn't answer (the route is still offered).
 */
export function tollText(t: RouteToll, consent: TollConsent): string | null {
  switch (t.status) {
    case 'ESTIMATED': {
      const e = t.estimate;
      const pass = e.transponders_applied.length ? ` · ${e.transponders_applied.map(passName).join('/')} rates` : '';
      return `Tolls ≈ ${money(e.total)} (estimate, as of ${formatClock(new Date(e.computed_at))})${pass}`;
    }
    case 'UNAVAILABLE':
      return 'Toll estimate unavailable';
    case 'NOT_REQUESTED':
      return consent === 'declined' ? 'Toll estimates are off' : null;
  }
}

export function TollLine({ toll, consent }: { toll: RouteToll; consent: TollConsent }) {
  const text = tollText(toll, consent);
  if (!text) return null;
  return (
    <Text style={[styles.line, toll.status === 'UNAVAILABLE' && styles.unavailable]} testID="toll-line">
      {text}
    </Text>
  );
}

const styles = StyleSheet.create({
  line: { color: colors.text, fontSize: 15, marginTop: 4 },
  unavailable: { color: colors.muted },
});
