import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { TrafficItem, TrafficOnRoute } from '@drayvision/shared';
import { formatClock, formatDistance, formatDuration } from '../navigation/format';
import type { Offer } from '../navigation/navState';
import { colors, space, touch } from '../theme';

const what = (i: TrafficItem) => (i.type === 'ROADWORK' ? 'Roadwork' : i.type === 'CLOSURE' ? 'Closure' : 'Incident');

/** One line about a traffic item, always with its source time and attribution (511NY agreement). */
export function trafficLine(i: TrafficItem): string {
  const road = [i.roadway, i.direction].filter(Boolean).join(' ');
  const lanes = i.blocking ? 'all lanes blocked' : (i.lanes ?? '');
  return `${what(i)}${road ? ` · ${road}` : ''}${lanes ? ` · ${lanes}` : ''} · reported ${formatClock(new Date(i.published_at))} · ${i.source.attribution}`;
}

/**
 * Navigation banner for traffic (Phase 7). While driving, only SAFETY-RELEVANT items appear —
 * a severe item ahead (blocking, or major) — never a feed to browse. The driver may ask for a
 * way around it; the detour is validated by the server and OFFERED, never switched silently.
 */
export function TrafficBanner({
  ahead,
  alongM,
  offer,
  currentDurationS,
  onFindDetour,
  onAccept,
  onDismiss,
}: {
  ahead: TrafficOnRoute | undefined;
  alongM: number;
  offer: Offer | null;
  currentDurationS: number;
  onFindDetour: (item: TrafficItem) => void;
  onAccept: () => void;
  onDismiss: () => void;
}) {
  if (offer) {
    return (
      <View style={[styles.banner, styles.offer]} testID={`traffic-offer-${offer.status}`}>
        {offer.status === 'searching' ? (
          <Text style={styles.text}>Looking for a truck-safe way around…</Text>
        ) : offer.status === 'ready' ? (
          <>
            <Text style={styles.text}>
              Detour avoids the {what(offer.avoiding).toLowerCase()}: {formatDuration(offer.route.duration_s)} · {formatDistance(offer.route.distance_m)}
              {offer.route.duration_s > currentDurationS ? ` (+${formatDuration(offer.route.duration_s - currentDurationS)})` : ''}
            </Text>
            <View style={styles.row}>
              <Pressable accessibilityRole="button" onPress={onDismiss} style={[styles.button, styles.secondary]} testID="offer-keep">
                <Text style={styles.buttonText}>Keep route</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={onAccept} style={styles.button} testID="offer-accept">
                <Text style={styles.buttonText}>Take detour</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <>
            <Text style={styles.text}>{offer.message}</Text>
            <Pressable accessibilityRole="button" onPress={onDismiss} style={[styles.button, styles.secondary]} testID="offer-dismiss">
              <Text style={styles.buttonText}>OK</Text>
            </Pressable>
          </>
        )}
      </View>
    );
  }
  if (!ahead) return null;
  return (
    <View style={styles.banner} testID="traffic-banner">
      <Text style={styles.title}>
        ⚠ {what(ahead.item)} ahead · {formatDistance(Math.max(0, ahead.distance_along_route_m - alongM))}
      </Text>
      <Text style={styles.text}>{trafficLine(ahead.item)}</Text>
      <Pressable accessibilityRole="button" onPress={() => onFindDetour(ahead.item)} style={styles.button} testID="find-detour">
        <Text style={styles.buttonText}>Find a way around</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { backgroundColor: '#5a1d1d', padding: space.sm, gap: space.xs },
  offer: { backgroundColor: '#1d3a5a' },
  title: { color: colors.text, fontSize: 18, fontWeight: '800' },
  text: { color: colors.text, fontSize: 15 },
  row: { flexDirection: 'row', gap: space.sm },
  button: { backgroundColor: colors.accent, borderRadius: 10, minHeight: touch.minTarget, justifyContent: 'center', paddingHorizontal: space.md, flex: 1 },
  secondary: { backgroundColor: colors.surface },
  buttonText: { color: colors.bg, fontSize: 16, fontWeight: '800', textAlign: 'center' },
});
