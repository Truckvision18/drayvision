import type { PortSharingTerms } from '@drayvision/shared';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Button } from '../components/ui';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space } from '../theme';
import { sharingTermsText } from './format';
import { usePortTracking } from './PortTrackingContext';

const OFF = 'Driver wait reports and trip sharing are switched off for now.';

/**
 * Share your gate wait for THIS trip (Phase 11). Off unless the driver turns it on here, after
 * reading what is shared, from where, for how long, and how long it is kept — all from the
 * server's own terms. Turning it on is parked only (a decision with text to read); stopping is
 * always one tap, anywhere, including while driving (TrackingStatus).
 */
export function TrackingOptIn({ terminalId, moveId, terms }: { terminalId: string; moveId: string | null; terms: PortSharingTerms }) {
  const tracking = usePortTracking();
  if (tracking.session) return <TrackingStatus />;
  if (!terms.enabled) {
    return (
      <Text style={styles.muted} testID="tracking-disabled">
        {terms.message ?? OFF}
      </Text>
    );
  }
  return (
    <View style={styles.stack} testID="tracking-opt-in">
      {tracking.message ? (
        <Text style={styles.ok} testID="tracking-message">
          {tracking.message}
        </Text>
      ) : null}
      <ParkedOnly surface="uploads" fallback={<Text style={styles.muted}>You can turn on gate-wait sharing when you’re parked.</Text>}>
        <View style={styles.stack}>
          <Text style={styles.text}>Help other drivers with an honest wait time — optional, for this trip only, off unless you turn it on.</Text>
          {sharingTermsText(terms).map((line) => (
            <Text key={line} style={styles.muted}>
              • {line}
            </Text>
          ))}
          <Button label={tracking.busy ? 'Starting…' : 'Share my gate wait for this trip'} kind="secondary" onPress={() => void tracking.start(terminalId, moveId)} disabled={tracking.busy} testID="tracking-start" />
          {tracking.error ? (
            <Text style={styles.error} testID="tracking-error">
              {tracking.error}
            </Text>
          ) : null}
        </View>
      </ParkedOnly>
    </View>
  );
}

/** "Sharing your gate wait … · Stop": shown wherever a session is on. Never gated: stopping must always be possible. */
export function TrackingStatus() {
  const tracking = usePortTracking();
  if (!tracking.session) return null;
  return (
    <View style={styles.status} testID="tracking-status">
      <Text style={styles.text}>{tracking.session.message}</Text>
      <Button label={tracking.busy ? 'Stopping…' : 'Stop sharing'} kind="danger" onPress={() => void tracking.stop('driver')} disabled={tracking.busy} testID="tracking-stop" />
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.sm },
  status: { gap: space.sm, borderLeftWidth: 4, borderLeftColor: colors.accent, paddingLeft: space.sm },
  text: { color: colors.text, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 15 },
  ok: { color: colors.ok, fontSize: 15, fontWeight: '600' },
  error: { color: colors.danger, fontSize: 15 },
});
