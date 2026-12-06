import type { Contribution } from '@drayvision/shared';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api/ApiContext';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space } from '../theme';
import { contributionTitle, dayText, STATUS_TEXT } from './format';

/**
 * My contributions (Phase 10): where each one stands, and — when a moderator turned one down or
 * retired it — the reason, in their words. Parked only, like every upload surface.
 */
export function MyContributions() {
  return (
    <ParkedOnly surface="uploads" fallback={null}>
      <List />
    </ParkedOnly>
  );
}

function List() {
  const api = useApi();
  const [items, setItems] = useState<Contribution[] | null>(null);
  useEffect(() => {
    let live = true;
    api.myContributions().then(
      (c) => live && setItems(c),
      () => live && setItems([]),
    );
    return () => {
      live = false;
    };
  }, [api]);

  return (
    <View style={styles.stack} testID="my-contributions">
      <Text style={styles.h2}>My contributions</Text>
      {items === null ? <Text style={styles.muted}>Loading…</Text> : null}
      {items?.length === 0 ? <Text style={styles.muted}>None yet. After you arrive and park, you can add photos and notes on the Know Before tab.</Text> : null}
      {(items ?? []).map((c) => (
        <View key={c.id} style={styles.item} testID={`my-contribution-${c.id}`}>
          <Text style={styles.title}>
            {contributionTitle(c)} · {STATUS_TEXT[c.status]}
          </Text>
          <Text style={styles.muted}>Sent {dayText(c.created_at)}</Text>
          {c.feedback ? (
            <Text style={styles.text} testID={`my-contribution-feedback-${c.id}`}>
              {c.feedback}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.sm, marginTop: space.lg },
  h2: { color: colors.text, fontSize: 20, fontWeight: '700' },
  item: { backgroundColor: colors.surface, borderRadius: 12, padding: space.md, gap: space.xs },
  title: { color: colors.text, fontSize: 16, fontWeight: '700' },
  text: { color: colors.text, fontSize: 15 },
  muted: { color: colors.muted, fontSize: 15 },
});
