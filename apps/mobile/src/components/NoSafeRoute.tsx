import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import type { BlockingHazard } from '@drayvision/shared';
import { colors, space } from '../theme';

/**
 * Phase 5 "no verified safe route found": the safety layer rejected every candidate. We say so
 * plainly and list what blocked them, with each record's source — and draw no route at all.
 */
export function NoSafeRoute({ message, hazards }: { message: string; hazards: BlockingHazard[] }) {
  return (
    <View testID="no-safe-route">
      <Text style={styles.title} accessibilityRole="header">
        No verified safe route found
      </Text>
      <Text style={styles.message}>{message}</Text>
      {hazards.length > 0 ? (
        <ScrollView style={styles.list}>
          {hazards.map((h) => (
            <View key={h.hazard_id} style={styles.hazard} testID="blocking-hazard">
              <Text style={styles.reason}>{h.reason}</Text>
              <Text style={styles.detail}>{h.description}</Text>
              <Text style={styles.source}>
                Source: {h.source_name} ({h.source_date})
              </Text>
            </View>
          ))}
        </ScrollView>
      ) : null}
      <Text style={styles.notice}>Restriction data is incomplete — always obey posted signs.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  title: { color: colors.danger, fontSize: 20, fontWeight: '800', textAlign: 'center' },
  message: { color: colors.text, fontSize: 16, marginTop: space.xs, textAlign: 'center' },
  list: { maxHeight: 220, marginTop: space.sm },
  hazard: { backgroundColor: colors.surface, borderRadius: 10, padding: space.sm, marginBottom: space.xs },
  reason: { color: colors.text, fontSize: 16, fontWeight: '700' },
  detail: { color: colors.muted, fontSize: 14, marginTop: 2 },
  source: { color: colors.muted, fontSize: 13, marginTop: 2 },
  notice: { color: colors.muted, fontSize: 13, textAlign: 'center', marginTop: space.xs },
});
