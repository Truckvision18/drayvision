import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { feetToMetres, type HazardReport, type HazardReportCreate, type HazardReportKind } from '@drayvision/shared';
import { useApi } from '../api/ApiContext';
import { ApiError } from '../api/client';
import { Button } from '../components/ui';
import { MyContributions } from '../contrib/MyContributions';
import { useLocation } from '../location/LocationContext';
import { useNav } from '../navigation/NavContext';
import { activeRoute } from '../navigation/navState';
import { DrivingHint, useParkedGate } from '../safety/parkedGate';
import { config } from '../config';
import { colors, space, touch } from '../theme';

const KINDS: Array<{ kind: HazardReportKind; label: string; icon: string; detail: string }> = [
  { kind: 'WRONG_CLEARANCE', label: 'Wrong clearance', icon: '🌉', detail: 'The posted bridge height differs from ours' },
  { kind: 'MISSING_RESTRICTION', label: 'Missing restriction', icon: '⛔', detail: 'A truck ban, weight or size sign we don’t show' },
  { kind: 'UNSAFE_INSTRUCTION', label: 'Unsafe instruction', icon: '⚠️', detail: 'A turn or road the route shouldn’t use' },
];

const STATUS_TEXT: Record<HazardReport['status'], string> = {
  SUBMITTED: 'Waiting for review',
  ACCEPTED: 'Verified — goes live with the next safety-data update',
  REJECTED: 'Not verified',
  SHIPPED: 'Verified and live',
};

/**
 * Driver hazard reports (Phase 5) — from a PARKED truck only. A report is input, not truth: it
 * goes to a review queue and changes nothing about routing until a reviewer verifies it and it
 * ships in a new safety-data version. The driver is thanked here when that happens.
 *
 * Phase 12: "Breakdown help" opens the stops directory on repair and tire services (the
 * BREAKDOWN driver context: mobile mechanics and tire companies may be shown, labelled).
 */
export function ReportsScreen({ onBreakdownHelp }: { onBreakdownHelp?: () => void }) {
  const api = useApi();
  const { fix } = useLocation();
  const { state } = useNav();
  const [kind, setKind] = useState<HazardReportKind>('WRONG_CLEARANCE');
  const [feet, setFeet] = useState('');
  const [inches, setInches] = useState('');
  const [restriction, setRestriction] = useState('');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const [mine, setMine] = useState<HazardReport[]>([]);
  const gate = useParkedGate('uploads');
  const parked = gate.open;

  const refresh = useCallback(() => {
    api.myHazardReports().then(setMine, () => undefined);
  }, [api]);
  useEffect(() => {
    if (parked) refresh();
  }, [parked, refresh]);

  if (!parked) {
    return (
      <View style={styles.locked} testID="reports-locked">
        <Text style={styles.lockTitle}>Reports are available when you’re parked</Text>
        {!gate.open && gate.reason === 'driver-says-driving' ? (
          <DrivingHint />
        ) : (
          <Text style={styles.muted}>Pull over somewhere safe, then tell us what you saw.</Text>
        )}
      </View>
    );
  }

  const route = activeRoute(state);
  const ft = Number(feet);
  const inch = inches === '' ? 0 : Number(inches);
  const clearance = feet !== '' && Number.isFinite(ft) && Number.isFinite(inch) && inch >= 0 && inch < 12 && ft > 0 ? feetToMetres(ft + inch / 12) : null;
  const missing =
    !fix
      ? 'Waiting for your location…'
      : kind === 'WRONG_CLEARANCE' && clearance === null
        ? 'Enter the clearance on the sign'
        : kind === 'MISSING_RESTRICTION' && clearance === null && restriction.trim() === ''
          ? 'Describe the restriction (or enter the posted clearance)'
          : kind === 'UNSAFE_INSTRUCTION' && !route
            ? 'An unsafe instruction is reported from a planned or active route'
            : null;

  async function submit() {
    if (missing || !fix) return;
    const progress = state.phase === 'navigating' ? state.progress : null;
    const input: HazardReportCreate = {
      kind,
      location: fix.location,
      ...(clearance !== null ? { observed_clearance_m: Number(clearance.toFixed(3)) } : {}),
      ...(restriction.trim() ? { observed_restriction: restriction.trim() } : {}),
      ...(kind === 'UNSAFE_INSTRUCTION' && route ? { route_id: route.route_id, ...(progress ? { maneuver_index: progress.nextManeuverIndex } : {}) } : {}),
      note: note.trim(),
      vehicle_state: 'PARKED',
    };
    setSending(true);
    try {
      await api.submitHazardReport(input);
      setOutcome({ ok: true, text: 'Thanks — sent for review. Reports don’t change routing until a reviewer verifies them.' });
      setFeet('');
      setInches('');
      setRestriction('');
      setNote('');
      refresh();
    } catch (e) {
      setOutcome({ ok: false, text: e instanceof ApiError ? e.message : 'Could not send the report — try again.' });
    } finally {
      setSending(false);
    }
  }

  const shipped = mine.filter((r) => r.status === 'SHIPPED');
  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="reports-screen">
      {shipped.length > 0 ? (
        <View style={styles.thanks} testID="report-thanks">
          <Text style={styles.thanksText}>{shipped[0]!.acknowledgement}</Text>
        </View>
      ) : null}

      {onBreakdownHelp ? (
        <View style={styles.breakdown}>
          <Text style={styles.breakdownText}>Broken down? Find repair and tire services near you.</Text>
          <Button label="Breakdown help" onPress={onBreakdownHelp} testID="breakdown-help" />
        </View>
      ) : null}

      <Text style={styles.h1}>Report a road problem</Text>
      {/* Big one-tap cards (Addendum v1.3 rule 8: report cards ≥ 84 pt), reachable with a thumb. */}
      <View style={styles.kinds} accessibilityRole="radiogroup" accessibilityLabel="What kind of problem?">
        {KINDS.map((k) => {
          const on = kind === k.kind;
          return (
            <Pressable
              key={k.kind}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={`${k.label}: ${k.detail}`}
              onPress={() => setKind(k.kind)}
              style={[styles.kindCard, on && styles.kindCardOn]}
              testID={`report-kind-${k.kind}`}
            >
              <Text style={styles.kindIcon}>{k.icon}</Text>
              <Text style={[styles.kindLabel, on && styles.kindLabelOn]}>{k.label}</Text>
              <Text style={[styles.kindDetail, on && styles.kindLabelOn]}>{k.detail}</Text>
            </Pressable>
          );
        })}
      </View>

      {kind !== 'UNSAFE_INSTRUCTION' ? (
        <View style={styles.row}>
          <Text style={styles.label}>Posted clearance</Text>
          <TextInput style={styles.small} keyboardType="number-pad" placeholder="ft" placeholderTextColor={colors.muted} value={feet} onChangeText={setFeet} testID="report-feet" />
          <TextInput style={styles.small} keyboardType="number-pad" placeholder="in" placeholderTextColor={colors.muted} value={inches} onChangeText={setInches} testID="report-inches" />
        </View>
      ) : (
        <Text style={styles.muted}>{route ? 'About the route you’re on.' : 'Plan or start a route first.'}</Text>
      )}
      {kind === 'MISSING_RESTRICTION' ? (
        <TextInput style={styles.input} placeholder="What does the sign say? (e.g. No trucks over 5 tons)" placeholderTextColor={colors.muted} value={restriction} onChangeText={setRestriction} testID="report-restriction" />
      ) : null}
      <TextInput style={styles.input} placeholder="Anything else (optional)" placeholderTextColor={colors.muted} value={note} onChangeText={setNote} testID="report-note" />

      {missing ? <Text style={styles.muted}>{missing}</Text> : null}
      <Button label={sending ? 'Sending…' : 'Send report'} onPress={() => void submit()} disabled={!!missing || sending} testID="report-submit" />
      {outcome ? (
        <Text style={[styles.outcome, { color: outcome.ok ? colors.ok : colors.danger }]} testID="report-outcome">
          {outcome.text}
        </Text>
      ) : null}

      <Text style={styles.h2}>My reports</Text>
      {mine.length === 0 ? <Text style={styles.muted}>None yet.</Text> : null}
      {mine.map((r) => (
        <View key={r.id} style={styles.report} testID={`my-report-${r.status}`}>
          <Text style={styles.reportTitle}>
            {KINDS.find((k) => k.kind === r.kind)?.label} · {STATUS_TEXT[r.status]}
          </Text>
          {r.acknowledgement ? <Text style={styles.muted}>{r.acknowledgement}</Text> : null}
        </View>
      ))}

      <MyContributions />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.md, gap: space.sm },
  locked: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.lg, backgroundColor: colors.bg },
  lockTitle: { color: colors.text, fontSize: 20, fontWeight: '700', textAlign: 'center' },
  h1: { color: colors.text, fontSize: 22, fontWeight: '800' },
  h2: { color: colors.text, fontSize: 18, fontWeight: '700', marginTop: space.md },
  kinds: { flexDirection: 'row', gap: space.sm },
  kindCard: {
    flex: 1,
    minHeight: config.phone.reportCardMinHeight,
    borderRadius: 14,
    padding: space.sm,
    backgroundColor: colors.surface,
    borderWidth: 2,
    borderColor: 'transparent',
    justifyContent: 'center',
    gap: 2,
  },
  kindCardOn: { backgroundColor: colors.blue, borderColor: colors.blueLight },
  kindIcon: { fontSize: 22 },
  kindLabel: { color: colors.text, fontSize: 15, fontWeight: '800' },
  kindLabelOn: { color: '#fff' },
  kindDetail: { color: colors.muted, fontSize: config.phone.minFontSize, lineHeight: 15 },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  label: { color: colors.text, fontSize: 16, flex: 1 },
  small: { backgroundColor: colors.surface, color: colors.text, fontSize: 18, minHeight: touch.minTarget, width: 72, borderRadius: 10, paddingHorizontal: space.sm },
  input: { backgroundColor: colors.surface, color: colors.text, fontSize: 16, minHeight: touch.minTarget, borderRadius: 10, paddingHorizontal: space.sm },
  muted: { color: colors.muted, fontSize: 15 },
  outcome: { fontSize: 15, fontWeight: '600' },
  thanks: { backgroundColor: colors.surface, borderLeftWidth: 4, borderLeftColor: colors.ok, padding: space.sm, borderRadius: 8 },
  thanksText: { color: colors.text, fontSize: 15 },
  report: { backgroundColor: colors.surface, padding: space.sm, borderRadius: 10 },
  breakdown: { backgroundColor: colors.surface, padding: space.sm, borderRadius: 12, gap: space.sm },
  breakdownText: { color: colors.text, fontSize: 16, fontWeight: '600' },
  reportTitle: { color: colors.text, fontSize: 16, fontWeight: '600' },
});
