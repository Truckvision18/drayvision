import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { Route } from '@drayvision/shared';
import { colors, space } from '../theme';

/**
 * Phase 14: why turn-by-turn isn't offered on this route (it leaves the verified corridors, a
 * safety pull-back touches it, or the server couldn't confirm coverage). The route still works for
 * planning, previews and Know Before You Go. The words come from the server.
 */
export function PlanningOnlyNotice({ route, testID = 'planning-only' }: { route: Route | null; testID?: string }) {
  if (!route || route.guidance.mode === 'TURN_BY_TURN') return null;
  return (
    <View style={styles.box} accessibilityRole="alert" accessibilityLabel={`Planning only. ${route.guidance.message}`} testID={testID}>
      <Text style={styles.title}>Planning only — no turn-by-turn</Text>
      <Text style={styles.body}>{route.guidance.message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { backgroundColor: '#fef3c7', borderRadius: 12, padding: space.md, marginBottom: space.sm, borderWidth: 1, borderColor: '#f59e0b' },
  title: { color: '#78350f', fontSize: 15, fontWeight: '800' },
  body: { color: '#78350f', fontSize: 14, lineHeight: 19, marginTop: 2 },
});
