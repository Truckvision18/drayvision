import type { PortReportResult, PortSharingTerms, WaitEstimate } from '@drayvision/shared';
import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api/ApiContext';
import { ApiError } from '../api/client';
import { Button } from '../components/ui';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space } from '../theme';

const WAITS = [15, 30, 45, 60, 90, 120];
const OFF = 'Driver wait reports and trip sharing are switched off for now.';

const errorText = (e: unknown): string => (e instanceof ApiError ? e.message : 'Couldn’t send that — check your connection and try again.');

/**
 * At the gate (Phase 11): "arrived at gate" / "cleared the gate", a simple wait report, and a
 * correction when the estimate is wrong right now ("moving fast" / "stopped"). Parked only,
 * through the shared gate. Each is kept without the driver's name, as part of the terminal's
 * estimate — and corrections are shown with the estimate, so drivers see how it was produced.
 */
export function GateReports({ terminalId, terms, onWait }: { terminalId: string; terms: PortSharingTerms; onWait?: (wait: WaitEstimate) => void }) {
  if (!terms.enabled) {
    return (
      <Text style={styles.muted} testID="port-reports-disabled">
        {terms.message ?? OFF}
      </Text>
    );
  }
  return (
    <ParkedOnly surface="uploads">
      <Panel terminalId={terminalId} {...(onWait ? { onWait } : {})} />
    </ParkedOnly>
  );
}

function Panel({ terminalId, onWait }: { terminalId: string; onWait?: (wait: WaitEstimate) => void }) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  const send = (call: () => Promise<PortReportResult>) => async () => {
    setBusy(true);
    try {
      const r = await call();
      setOutcome({ ok: r.recorded, text: r.message });
      onWait?.(r.wait);
    } catch (e) {
      setOutcome({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.stack} testID="gate-reports">
      {outcome ? (
        <Text style={[styles.outcome, { color: outcome.ok ? colors.ok : colors.warn }]} testID="port-report-outcome">
          {outcome.text}
        </Text>
      ) : null}
      <View style={styles.row}>
        <Button label="Arrived at the gate" kind="secondary" disabled={busy} onPress={send(() => api.gateEvent(terminalId, { kind: 'ARRIVED_AT_GATE', vehicle_state: 'PARKED' }))} testID="gate-arrived" />
        <Button label="Cleared the gate" kind="secondary" disabled={busy} onPress={send(() => api.gateEvent(terminalId, { kind: 'CLEARED_GATE', vehicle_state: 'PARKED' }))} testID="gate-cleared" />
      </View>
      <Text style={styles.label}>Or: how long was your wait at the gate?</Text>
      <View style={styles.row}>
        {WAITS.map((m) => (
          <Button key={m} label={`${m} min`} kind="secondary" disabled={busy} onPress={send(() => api.waitReport(terminalId, { wait_minutes: m, vehicle_state: 'PARKED' }))} testID={`wait-report-${m}`} />
        ))}
      </View>
      <Text style={styles.label}>Is the estimate wrong right now?</Text>
      <View style={styles.row}>
        <Button label="Gate is moving fast" kind="secondary" disabled={busy} onPress={send(() => api.waitCorrection(terminalId, { kind: 'MOVING_FAST', vehicle_state: 'PARKED' }))} testID="correction-MOVING_FAST" />
        <Button label="Gate is stopped" kind="secondary" disabled={busy} onPress={send(() => api.waitCorrection(terminalId, { kind: 'STOPPED', vehicle_state: 'PARKED' }))} testID="correction-STOPPED" />
      </View>
      <Text style={styles.muted}>Kept without your name, only as part of this terminal’s estimate. Other drivers never see who reported.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.sm },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  label: { color: colors.text, fontSize: 16, fontWeight: '600' },
  muted: { color: colors.muted, fontSize: 15 },
  outcome: { fontSize: 16, fontWeight: '600' },
});
