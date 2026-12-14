import { PORT_AREA_TEXT, type PortsResponse, type TerminalDetail, type TerminalSummary } from '@drayvision/shared';
import React, { useCallback, useEffect, useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api/ApiContext';
import { ApiError } from '../api/client';
import { CameraItem } from '../cameras/CameraItem';
import { Button } from '../components/ui';
import { config } from '../config';
import { formatDistance } from '../navigation/format';
import { GateReports } from '../port/GateReports';
import { TrackingStatus } from '../port/TrackingOptIn';
import { WaitEstimateView } from '../port/WaitEstimateView';
import { appointmentText, gateHoursText } from '../port/format';
import { useDestination } from '../preview/DestinationContext';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space, touch } from '../theme';
import { FacilitiesScreen } from './FacilitiesScreen';

type Segment = 'terminals' | 'map';

const errorText = (e: unknown, what: string): string => (e instanceof ApiError ? e.message : `Couldn’t load ${what} — check your connection and try again.`);

/**
 * Port (Phase 11 — the NY/NJ pilot). The terminal directory (each record with its source and
 * last-verified date; stale records say so), each terminal's gate wait WITH its confidence and
 * basis, gate hours as published, the Phase 8 cameras near it, and the move picker: choose a move
 * and Know Before You Go opens pre-filled for it, aimed at the move's verified gate.
 * The map segment is the facility map from Phase 2.
 */
export function PortScreen({ onOpenKbyg }: { onOpenKbyg: () => void }) {
  const [segment, setSegment] = useState<Segment>('terminals');
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <View style={styles.fill} testID="screen-Port">
      <View style={styles.segments} accessibilityRole="tablist">
        <SegmentButton label="Terminals" on={segment === 'terminals'} onPress={() => setSegment('terminals')} testID="port-segment-terminals" />
        <SegmentButton label="Map" on={segment === 'map'} onPress={() => setSegment('map')} testID="port-segment-map" />
      </View>
      {segment === 'map' ? (
        <FacilitiesScreen />
      ) : selected ? (
        <TerminalView terminalId={selected} onBack={() => setSelected(null)} onOpenKbyg={onOpenKbyg} />
      ) : (
        <Directory onSelect={setSelected} />
      )}
    </View>
  );
}

function Directory({ onSelect }: { onSelect: (id: string) => void }) {
  const api = useApi();
  const [data, setData] = useState<PortsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      api.ports().then(
        (d) => {
          if (!live) return;
          setData(d);
          setError(null);
        },
        (e: unknown) => live && setError(errorText(e, 'the port directory')),
      );
    void load();
    const id = setInterval(() => void load(), config.ports.waitRefreshSeconds * 1000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [api]);

  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="port-directory">
      <TrackingStatus />
      {error ? (
        <Text style={styles.error} testID="port-error">
          {error}
        </Text>
      ) : null}
      {!data && !error ? <Text style={styles.muted}>Loading terminals…</Text> : null}
      {data?.message ? (
        <Text style={styles.muted} testID="port-directory-empty">
          {data.message}
        </Text>
      ) : null}
      {data?.terminals.map((t) => <TerminalRow key={t.facility_id} terminal={t} onPress={() => onSelect(t.facility_id)} />)}
      {data ? <Text style={styles.small}>Directory {data.directory_version}. Gate hours and processes are as each terminal publishes them — check its own notices before you go.</Text> : null}
    </ScrollView>
  );
}

function TerminalRow({ terminal: t, onPress }: { terminal: TerminalSummary; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={styles.card} testID={`terminal-${t.facility_id}`}>
      <Text style={styles.name}>{t.name}</Text>
      <Text style={styles.muted}>
        {PORT_AREA_TEXT[t.port_area]} · {t.operator}
      </Text>
      {t.freshness.state === 'STALE' ? (
        <Text style={styles.stale} testID={`terminal-stale-${t.facility_id}`}>
          {t.freshness.message}
        </Text>
      ) : null}
      <WaitEstimateView wait={t.wait} compact testID={`terminal-wait-${t.facility_id}`} />
    </Pressable>
  );
}

function TerminalView({ terminalId, onBack, onOpenKbyg }: { terminalId: string; onBack: () => void; onOpenKbyg: () => void }) {
  const api = useApi();
  const dest = useDestination();
  const [detail, setDetail] = useState<TerminalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.terminal(terminalId).then(
      (d) => live && setDetail(d),
      (e: unknown) => live && setError(errorText(e, 'this terminal')),
    );
    return () => {
      live = false;
    };
  }, [api, terminalId]);

  const chooseMove = useCallback(
    async (moveId: string) => {
      onOpenKbyg();
      await dest.previewFacility(terminalId, { moveId });
    },
    [dest, terminalId, onOpenKbyg],
  );

  if (error) {
    return (
      <View style={styles.content}>
        <Button label="All terminals" kind="secondary" onPress={onBack} testID="terminal-back" />
        <Text style={styles.error} testID="port-error">
          {error}
        </Text>
      </View>
    );
  }
  if (!detail) return <Text style={[styles.muted, styles.content]}>Loading…</Text>;
  const d = detail;
  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="terminal-detail">
      <Button label="All terminals" kind="secondary" onPress={onBack} testID="terminal-back" />
      <TrackingStatus />
      <View style={styles.card}>
        <Text style={styles.h1} accessibilityRole="header">
          {d.name}
        </Text>
        <Text style={styles.muted}>
          {PORT_AREA_TEXT[d.port_area]} · {d.operator}
        </Text>
        <Text style={styles.muted}>{d.street_address}</Text>
        <Text style={d.freshness.state === 'STALE' ? styles.stale : styles.small} testID={d.freshness.state === 'STALE' ? 'terminal-stale' : 'terminal-verified'}>
          {d.freshness.message}
        </Text>
      </View>

      <Block title="Gate wait">
        <WaitEstimateView wait={d.wait} testID="terminal-wait" />
      </Block>

      <Block title="Your move">
        <Text style={styles.muted}>Choose your move: Know Before You Go opens for it, aimed at its truck gate.</Text>
        {d.moves.length === 0 ? <Text style={styles.muted}>No moves published for this terminal yet.</Text> : null}
        {d.moves.map((m) => {
          const appt = appointmentText(m);
          return (
            <Pressable key={m.id} accessibilityRole="button" onPress={() => void chooseMove(m.id)} style={styles.move} testID={`move-${m.id}`}>
              <Text style={styles.moveLabel}>{m.label}</Text>
              {appt ? <Text style={m.appointment_required ? styles.warnText : styles.muted}>{appt}</Text> : null}
              {m.process ? <Text style={styles.muted}>{m.process}</Text> : null}
            </Pressable>
          );
        })}
      </Block>

      <Block title="Gate hours (as published)">
        <View testID="gate-hours">
          {d.gate_hours.length === 0 ? <Text style={styles.muted}>Not published in our directory yet — check the terminal’s own notices.</Text> : null}
          {d.gate_hours.map((h) => (
            <Text key={gateHoursText(h)} style={styles.text}>
              {gateHoursText(h)}
            </Text>
          ))}
        </View>
        {d.gate_info ? <Text style={styles.text}>{d.gate_info}</Text> : null}
        {d.status_link ? (
          <ParkedOnly surface="previews" fallback={<Text style={styles.muted}>The terminal’s own status page opens when you’re parked.</Text>}>
            <Button label={`Open ${d.status_link.label}`} kind="secondary" onPress={() => void Linking.openURL(d.status_link!.url)} testID="terminal-status-link" />
          </ParkedOnly>
        ) : null}
      </Block>

      <Block title="Cameras near the terminal">
        <ParkedOnly surface="cameras">
          {d.cameras.length === 0 ? <Text style={styles.muted}>No traffic cameras near this terminal in our registry.</Text> : null}
          {d.cameras.map(({ camera, distance_m }) => (
            <View key={camera.id} style={styles.stack}>
              <Text style={styles.small}>{formatDistance(distance_m)} from the terminal</Text>
              <CameraItem camera={camera} aheadM={null} />
            </View>
          ))}
        </ParkedOnly>
      </Block>

      <Block title="At the gate?">
        <GateReports terminalId={d.facility_id} terms={d.sharing} onWait={(wait) => setDetail({ ...d, wait })} />
      </Block>
    </ScrollView>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.card}>
      <Text style={styles.h2} accessibilityRole="header">
        {title}
      </Text>
      {children}
    </View>
  );
}

function SegmentButton({ label, on, onPress, testID }: { label: string; on: boolean; onPress: () => void; testID: string }) {
  return (
    <Pressable accessibilityRole="tab" accessibilityState={{ selected: on }} onPress={onPress} style={[styles.segment, on && styles.segmentOn]} testID={testID}>
      <Text style={[styles.segmentText, on && styles.segmentTextOn]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.md, gap: space.md },
  segments: { flexDirection: 'row', backgroundColor: colors.surface },
  segment: { flex: 1, minHeight: touch.minTarget, alignItems: 'center', justifyContent: 'center' },
  segmentOn: { borderBottomWidth: 3, borderBottomColor: colors.accent },
  segmentText: { color: colors.muted, fontSize: 15, fontWeight: '600' },
  segmentTextOn: { color: colors.accent },
  card: { backgroundColor: colors.surface, borderRadius: 12, padding: space.md, gap: space.sm },
  stack: { gap: space.xs },
  h1: { color: colors.text, fontSize: 22, fontWeight: '800' },
  h2: { color: colors.text, fontSize: 18, fontWeight: '700' },
  name: { color: colors.text, fontSize: 18, fontWeight: '700' },
  text: { color: colors.text, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 15 },
  small: { color: colors.muted, fontSize: 13 },
  stale: { color: colors.warn, fontSize: 15, fontWeight: '600' },
  warnText: { color: colors.warn, fontSize: 15, fontWeight: '600' },
  error: { color: colors.danger, fontSize: 15 },
  move: { minHeight: touch.minTarget, borderRadius: 10, borderWidth: 1, borderColor: colors.accent, padding: space.sm, gap: space.xs },
  moveLabel: { color: colors.text, fontSize: 17, fontWeight: '700' },
});
