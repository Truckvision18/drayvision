import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { config } from '../config';
import { colors, gradients } from '../theme';
import { GO_SIZE, PEEK_PADDING } from './layout';
import type { FitStrip } from './trip';

export type GoAction =
  | { kind: 'start'; onPress: () => void }
  | { kind: 'find'; onPress: () => void }
  | { kind: 'retry'; onPress: () => void }
  | { kind: 'profile'; label: string; onPress: () => void }
  | { kind: 'resume'; onPress: () => void }
  | { kind: 'none'; reason: string; label?: string };

const GO: Record<GoAction['kind'], { label: string; a11y: string; testID: string }> = {
  start: { label: '▶ GO', a11y: 'Go: start navigation on the selected route', testID: 'start-nav' },
  find: { label: 'Find route', a11y: 'Find a truck-safe route to this destination', testID: 'find-route' },
  retry: { label: 'Try again', a11y: 'Try planning the route again', testID: 'retry-plan' },
  profile: { label: 'Add truck', a11y: 'Add or complete your truck profile', testID: 'complete-profile-button' },
  resume: { label: '▶ Trip', a11y: 'Back to turn-by-turn guidance', testID: 'back-to-trip' },
  none: { label: '▶ GO', a11y: 'Go', testID: 'go-unavailable' },
};

const STRIP_BG: Record<FitStrip['tone'], { color: string; image: string }> = {
  fits: { color: '#15803d', image: gradients.fits },
  tight: { color: '#b45309', image: gradients.tight },
  caution: { color: '#b45309', image: gradients.tight },
  blocked: { color: '#991b1b', image: gradients.blocked },
  neutral: { color: '#334155', image: gradients.neutral },
};

/**
 * The peek content, pinned at the sheet's bottom and the same on every tab (rule 5):
 *  1. the gradient fit strip — "does it fit MY truck", with the numbers — which is also the
 *     My Truck chip: it names the profile every check ran for and opens the truck profiles;
 *  2. one combined arrival line plus a large ▶ GO pill (≥ 48 pt, gradient blue).
 */
export function PeekBar({
  fit,
  routingAs,
  truck,
  arrival,
  arrivalTestID,
  go,
  onTruck,
  truckA11y,
  testID,
}: {
  fit: FitStrip;
  /** "Routing as: Volvo + 40ft chassis", or why there is no profile. */
  routingAs: string;
  /** The truck's numbers, "13′6″ · 80,000 lb · 5 axles" — on screen at all times (v1.1 My Truck chip). */
  truck?: string | null;
  arrival: string;
  arrivalTestID?: string;
  go: GoAction;
  onTruck: () => void;
  truckA11y: string;
  testID?: string;
}) {
  const g = GO[go.kind];
  const label = go.kind === 'profile' ? go.label : go.kind === 'none' && go.label ? go.label : g.label;
  const enabled = go.kind !== 'none';
  return (
    <View style={styles.bar} testID={testID}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${truckA11y}. ${fit.text}`}
        accessibilityHint="Opens your truck profiles"
        onPress={onTruck}
        style={[styles.strip, { backgroundColor: STRIP_BG[fit.tone].color, backgroundImage: STRIP_BG[fit.tone].image }]}
        testID="my-truck-chip"
      >
        <Text style={styles.stripText} numberOfLines={2} testID="fit-strip">
          {fit.text}
        </Text>
        <View style={styles.truckRow}>
          <Text style={[styles.routingAs, styles.shrink]} numberOfLines={1}>
            {routingAs}
          </Text>
          {truck ? (
            <Text style={styles.routingAs} numberOfLines={1} testID="truck-summary">
              {` · ${truck}`}
            </Text>
          ) : null}
        </View>
      </Pressable>
      <View style={styles.row}>
        <Text style={styles.arrival} numberOfLines={2} testID={arrivalTestID ?? 'arrival-line'} accessibilityLiveRegion="polite">
          {arrival}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={enabled ? (go.kind === 'profile' ? label : g.a11y) : `Go is not available: ${go.kind === 'none' ? go.reason : ''}`}
          accessibilityState={{ disabled: !enabled }}
          disabled={!enabled}
          onPress={enabled ? go.onPress : undefined}
          style={[styles.go, !enabled && styles.goOff]}
          testID={g.testID}
        >
          <Text style={styles.goText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
            {label}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flex: 1, justifyContent: 'flex-end', paddingHorizontal: PEEK_PADDING, paddingBottom: PEEK_PADDING, gap: 8 },
  strip: { borderRadius: 14, paddingHorizontal: 10, paddingVertical: 6, minHeight: config.phone.minTarget, justifyContent: 'center' },
  stripText: { color: '#fff', fontSize: 13, lineHeight: 17, fontWeight: '700' },
  truckRow: { flexDirection: 'row' },
  routingAs: { color: 'rgba(255,255,255,0.85)', fontSize: config.phone.minFontSize, lineHeight: 15 },
  shrink: { flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  arrival: { flex: 1, color: colors.text, fontSize: 14, lineHeight: 18, fontWeight: '600' },
  go: {
    width: GO_SIZE.width,
    height: GO_SIZE.height,
    borderRadius: GO_SIZE.height / 2,
    backgroundColor: colors.blue,
    backgroundImage: gradients.go,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  goOff: { opacity: 0.45 },
  goText: { color: '#fff', fontSize: 17, fontWeight: '800' },
});
