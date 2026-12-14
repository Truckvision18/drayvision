import type { WaitEstimate } from '@drayvision/shared';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors, space } from '../theme';
import { waitHeadline } from './format';

/**
 * A terminal's gate wait (Phase 11). Always the headline WITH its confidence, then how the number
 * was produced: how many observations of which kind, how recent, and any corrections from drivers
 * on site. With no data it says so — it never guesses.
 */
export function WaitEstimateView({ wait, compact = false, testID = 'wait' }: { wait: WaitEstimate; compact?: boolean; testID?: string }) {
  if (wait.status === 'NO_DATA') {
    return (
      <View style={styles.box} testID={testID}>
        <Text style={styles.muted} testID={`${testID}-headline`}>
          {waitHeadline(wait)}
        </Text>
        {wait.corrections_text ? <Text style={styles.warn}>{wait.corrections_text}</Text> : null}
      </View>
    );
  }
  const low = wait.confidence === 'LOW';
  return (
    <View style={styles.box} testID={testID}>
      <Text style={[styles.headline, low && styles.lowConfidence]} testID={`${testID}-headline`}>
        {waitHeadline(wait)}
      </Text>
      <Text style={styles.muted} testID={`${testID}-basis`}>
        {wait.basis_text}
      </Text>
      {wait.corrections_text ? (
        <Text style={styles.warn} testID={`${testID}-corrections`}>
          {wait.corrections_text}
        </Text>
      ) : null}
      {!compact && wait.terminal_status ? (
        <Text style={styles.muted} testID={`${testID}-terminal-status`}>
          Terminal says: {wait.terminal_status.text} ({wait.terminal_status.attribution})
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: space.xs },
  headline: { color: colors.text, fontSize: 17, fontWeight: '700' },
  lowConfidence: { color: colors.warn },
  muted: { color: colors.muted, fontSize: 15 },
  warn: { color: colors.warn, fontSize: 15, fontWeight: '600' },
});
