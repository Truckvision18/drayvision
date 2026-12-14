import type { DestinationMatch, DestinationResolveResponse } from '@drayvision/shared';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useApi } from '../api/ApiContext';
import { Button } from '../components/ui';
import { colors, space, touch } from '../theme';

const ENTRANCE_BADGE: Record<DestinationMatch['target_kind'], string> = {
  VERIFIED_ENTRANCE: 'Verified truck entrance',
  ADDRESS_POINT: 'Truck entrance not yet verified',
  NONE: 'No location on file yet',
};

/** Phase 9 steps 1–3: type a delivery address → pick the facility → Preview Destination. */
export function DestinationSearch({ onPreview, busy }: { onPreview: (facilityId: string) => void; busy: boolean }) {
  const api = useApi();
  const [q, setQ] = useState('');
  const [result, setResult] = useState<DestinationResolveResponse | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function search() {
    setError(null);
    setSelected(null);
    try {
      const r = await api.resolveDestination(q.trim());
      setResult(r);
      if (r.matches.length === 1) setSelected(r.matches[0]!.facility_id);
    } catch (e) {
      setResult(null);
      setError(e instanceof Error ? e.message : 'Search failed');
    }
  }

  return (
    <View style={styles.box} testID="destination-search">
      <Text style={styles.label}>Delivery address or facility</Text>
      <TextInput
        value={q}
        onChangeText={setQ}
        onSubmitEditing={() => void search()}
        placeholder="e.g. 1 Fixture Way, Port Newark"
        placeholderTextColor={colors.muted}
        style={styles.input}
        autoCorrect={false}
        returnKeyType="search"
        accessibilityLabel="Delivery address or facility"
        testID="destination-input"
      />
      <Button label="Search" kind="secondary" onPress={() => void search()} disabled={q.trim().length < 3} testID="destination-search-button" />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {result?.message ? (
        <Text style={styles.muted} testID="destination-no-match">
          {result.message}
        </Text>
      ) : null}
      {result?.matches.map((m) => (
        <Pressable
          key={m.facility_id}
          accessibilityRole="radio"
          accessibilityState={{ selected: selected === m.facility_id }}
          onPress={() => setSelected(m.facility_id)}
          style={[styles.match, selected === m.facility_id && styles.matchSelected]}
          testID={`destination-match-${m.facility_id}`}
        >
          <Text style={styles.name}>{m.name}</Text>
          <Text style={styles.muted}>{m.street_address}</Text>
          <Text style={[styles.badge, m.target_kind === 'VERIFIED_ENTRANCE' ? styles.ok : styles.warn]}>{ENTRANCE_BADGE[m.target_kind]}</Text>
        </Pressable>
      ))}
      {result && result.matches.length > 0 ? (
        <Button label={busy ? 'Loading preview…' : 'Preview Destination'} onPress={() => selected && onPreview(selected)} disabled={!selected || busy} testID="preview-destination" />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: space.sm },
  label: { color: colors.text, fontSize: 17, fontWeight: '600' },
  input: { minHeight: touch.minTarget, borderRadius: 10, borderWidth: 1, borderColor: colors.muted, color: colors.text, fontSize: 17, paddingHorizontal: space.md },
  match: { minHeight: touch.minTarget, borderRadius: 10, padding: space.md, backgroundColor: colors.surface, borderWidth: 2, borderColor: 'transparent' },
  matchSelected: { borderColor: colors.accent },
  name: { color: colors.text, fontSize: 17, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 15 },
  badge: { fontSize: 14, fontWeight: '700', marginTop: space.xs },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  error: { color: colors.danger, fontSize: 15 },
});
