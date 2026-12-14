import type { PortMovePreview, WaitEstimate } from '@drayvision/shared';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors, space } from '../theme';
import { appointmentText, gateHoursText } from './format';
import { TrackingOptIn } from './TrackingOptIn';
import { WaitEstimateView } from './WaitEstimateView';

/**
 * Know Before You Go for a port move (Phase 11): the move and its published process, how
 * navigation targets it (said plainly when the move's own gate isn't verified), how fresh the
 * terminal's information is, the gate wait with its confidence and basis, the gate hours as
 * published, and the optional per-trip wait sharing.
 */
export function PortMoveBlock({ facilityId, port, wait }: { facilityId: string; port: PortMovePreview; wait: WaitEstimate | null }) {
  const move = port.move;
  const appt = move ? appointmentText(move) : null;
  const t = port.terminal;
  return (
    <View style={styles.stack} testID="kbyg-port">
      <Sub title="Your move">
        {move ? (
          <View style={styles.stack} testID={`kbyg-move-${move.id}`}>
            <Text style={styles.strong}>{move.label}</Text>
            {appt ? <Text style={move.appointment_required ? styles.warn : styles.muted}>{appt}</Text> : null}
            {move.process ? <Text style={styles.text}>{move.process}</Text> : null}
          </View>
        ) : (
          <Text style={styles.muted} testID="kbyg-no-move">
            Choose your move on the Port tab to aim at its gate and see its process.
          </Text>
        )}
        {port.target_note ? (
          <Text style={styles.warn} testID="kbyg-target-note">
            {port.target_note}
          </Text>
        ) : null}
        <Text style={t.freshness.state === 'STALE' ? styles.warn : styles.small} testID={t.freshness.state === 'STALE' ? 'kbyg-port-stale' : 'kbyg-port-verified'}>
          {t.freshness.message}
        </Text>
      </Sub>
      <Sub title="Gate wait">{wait ? <WaitEstimateView wait={wait} testID="kbyg-wait" /> : null}</Sub>
      <Sub title="Gate hours (as published)">
        <View testID="kbyg-gate-hours">
          {t.gate_hours.length === 0 ? <Text style={styles.muted}>Not published in our directory yet — check the terminal’s own notices.</Text> : null}
          {t.gate_hours.map((h) => (
            <Text key={gateHoursText(h)} style={styles.text}>
              {gateHoursText(h)}
            </Text>
          ))}
        </View>
        {t.gate_info ? <Text style={styles.text}>{t.gate_info}</Text> : null}
      </Sub>
      <Sub title="Share your gate wait (optional)">
        <TrackingOptIn terminalId={facilityId} moveId={move?.id ?? null} terms={port.sharing} />
      </Sub>
    </View>
  );
}

function Sub({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.sub}>
      <Text style={styles.h3}>{title}</Text>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.xs },
  sub: { gap: space.xs, marginTop: space.sm },
  h3: { color: colors.text, fontSize: 16, fontWeight: '700' },
  strong: { color: colors.text, fontSize: 17, fontWeight: '700' },
  text: { color: colors.text, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 15 },
  small: { color: colors.muted, fontSize: 13 },
  warn: { color: colors.warn, fontSize: 15, fontWeight: '600' },
});
