import React from 'react';
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { config } from '../config';
import { DRIVER_MODE_OPTIONS, useAwaitingParkedConfirmation, useDriverMode } from '../safety/parkedGate';
import { colors, glass } from '../theme';
import type { PhoneLayout } from './layout';
import type { LiveStatus } from './useLiveFeeds';

/**
 * The top of the phone layout (rules 1, 2, 7): the status row (data-status pill + Parked /
 * Driving toggle) under the Dynamic Island / notch, and the frosted search pill below it. These
 * are the only tappable things in the top third of the screen.
 */
export function TopBar({
  layout,
  live,
  search,
}: {
  layout: PhoneLayout;
  live: LiveStatus;
  /** Omitted during a trip: the destination is fixed until the trip ends. */
  search?: { query: string; setQuery: (q: string) => void; submit: () => void; busy: boolean };
}) {
  const r = layout.statusRow;
  return (
    <>
      <View style={[styles.statusRow, { left: r.x, top: r.y, width: r.width, height: r.height }]} pointerEvents="box-none">
        <LivePill live={live} />
        <DriverModeToggle width={layout.toggle.width} />
      </View>
      {search ? <SearchPill frame={layout.search} {...search} /> : null}
    </>
  );
}

/**
 * The small data-status pill (the reference's SAMPLE pill, rule 10). The app only ever shows
 * live API data, so it says LIVE when every traffic feed polled recently and NOT LIVE when any
 * feed is stale, never polled, switched off — or when we can't tell. Not a button.
 */
function LivePill({ live }: { live: LiveStatus }) {
  const on = live.state === 'live';
  return (
    <View style={[styles.pill, on ? styles.pillLive : styles.pillNotLive]} accessible accessibilityRole="text" accessibilityLabel={live.summary} testID="live-pill">
      <View style={[styles.dot, { backgroundColor: on ? colors.ok : colors.warn }]} />
      <Text style={styles.pillText}>{on ? 'LIVE' : 'NOT LIVE'}</Text>
    </View>
  );
}

/**
 * Parked / Driving (v1.1 §5 on the phone). Driving locks cameras, report buttons and browsing
 * at once; Parked hands the decision back to the phone's motion check, so it never unlocks a
 * moving truck — while that check hasn't confirmed the truck is still, the Parked segment shows
 * an amber dot and says so to VoiceOver.
 */
function DriverModeToggle({ width }: { width: number }) {
  const { mode, setMode } = useDriverMode();
  const awaiting = useAwaitingParkedConfirmation();
  return (
    <View style={[styles.toggle, { width }]} accessibilityRole="radiogroup" accessibilityLabel="Driver mode" testID="driver-mode">
      {DRIVER_MODE_OPTIONS.map((o) => {
        const on = mode === o.mode;
        const waiting = on && awaiting;
        return (
          <Pressable
            key={o.mode}
            accessibilityRole="radio"
            accessibilityState={{ checked: on }}
            accessibilityLabel={waiting ? `${o.label} — waiting for the phone to confirm the truck is stopped` : o.label}
            accessibilityHint={o.hint}
            onPress={() => setMode(o.mode)}
            style={[styles.segment, on && styles.segmentOn]}
            testID={`driver-mode-${o.mode}`}
          >
            <Text style={[styles.segmentText, on && styles.segmentTextOn]}>{o.label}</Text>
            {waiting ? <View style={styles.waiting} testID="driver-mode-awaiting" /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

/** One frosted pill: search field + Go + voice (rule 2). The field's text is ≥ 16 pt (no iOS focus zoom). */
function SearchPill({
  frame,
  query,
  setQuery,
  submit,
  busy,
}: {
  frame: PhoneLayout['search'];
  query: string;
  setQuery: (q: string) => void;
  submit: () => void;
  busy: boolean;
}) {
  const ready = query.trim().length >= 3 && !busy;
  return (
    <View style={[styles.search, { left: frame.x, top: frame.y, width: frame.width, height: frame.height }]} testID="search-pill">
      <Text style={styles.searchIcon} accessibilityElementsHidden importantForAccessibility="no">
        🔍
      </Text>
      <TextInput
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={() => ready && submit()}
        placeholder="Where to? Address or facility"
        placeholderTextColor={colors.muted}
        style={styles.input}
        autoCorrect={false}
        returnKeyType="go"
        accessibilityLabel="Where to? Delivery address or facility"
        testID="search-input"
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Search"
        accessibilityState={{ disabled: !ready, busy }}
        disabled={!ready}
        onPress={submit}
        style={[styles.go, !ready && styles.goOff]}
        testID="search-go"
      >
        <Text style={styles.goText}>Go</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Voice search"
        accessibilityHint="Voice search is not available yet"
        onPress={() => Alert.alert('Voice search', 'Voice search isn’t available yet. Type the address, or long-press the map to drop a pin.')}
        style={styles.voice}
        testID="search-voice"
      >
        <Text style={styles.voiceIcon}>🎤</Text>
      </Pressable>
    </View>
  );
}

const p = config.phone;
const styles = StyleSheet.create({
  statusRow: { position: 'absolute', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, height: 28, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
  pillLive: { backgroundColor: glass.fill, borderColor: 'rgba(48,164,108,0.7)' },
  pillNotLive: { backgroundColor: glass.fillStrong, borderColor: colors.warn },
  dot: { width: 8, height: 8, borderRadius: 4 },
  pillText: { color: colors.text, fontSize: p.minFontSize, fontWeight: '800', letterSpacing: 0.5 },
  toggle: { flexDirection: 'row', height: p.statusRowHeight, borderRadius: p.statusRowHeight / 2, backgroundColor: glass.fill, borderWidth: StyleSheet.hairlineWidth, borderColor: glass.edge, padding: 2 },
  segment: { flex: 1, minHeight: p.minTarget - 4, borderRadius: (p.minTarget - 4) / 2, alignItems: 'center', justifyContent: 'center' },
  segmentOn: { backgroundColor: colors.blue },
  segmentText: { color: colors.muted, fontSize: 14, fontWeight: '700' },
  segmentTextOn: { color: '#fff' },
  waiting: { position: 'absolute', top: 6, right: 10, width: 8, height: 8, borderRadius: 4, backgroundColor: colors.warn },
  search: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: p.searchHeight / 2,
    backgroundColor: glass.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: glass.edge,
    paddingLeft: 14,
    paddingRight: 4,
    gap: 4,
  },
  searchIcon: { fontSize: 16 },
  input: { flex: 1, color: colors.text, fontSize: p.searchFontSize, minHeight: p.minTarget },
  go: { width: p.minTarget, height: p.minTarget, borderRadius: p.minTarget / 2, backgroundColor: colors.blue, alignItems: 'center', justifyContent: 'center' },
  goOff: { opacity: 0.45 },
  goText: { color: '#fff', fontSize: 16, fontWeight: '800' },
  voice: { width: p.minTarget, height: p.minTarget, borderRadius: p.minTarget / 2, alignItems: 'center', justifyContent: 'center' },
  voiceIcon: { fontSize: 20 },
});
