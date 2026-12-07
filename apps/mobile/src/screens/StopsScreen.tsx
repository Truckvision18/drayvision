import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  SERVICE_KIND_TEXT,
  TRUCK_ATTRIBUTE_TEXT,
  type DirectoryItem,
  type DirectoryResponse,
  type DriverContext,
  type LngLat,
  type ServiceKind,
} from '@drayvision/shared';
import { useApi } from '../api/ApiContext';
import { ApiError } from '../api/client';
import { Button, Chip } from '../components/ui';
import { config } from '../config';
import { useLocation } from '../location/LocationContext';
import { formatDistance } from '../navigation/format';
import { ParkedOnly } from '../safety/parkedGate';
import { SponsoredCard } from '../sponsored/SponsoredCard';
import { SponsoredDetail } from '../sponsored/SponsoredDetail';
import { useDirections } from '../sponsored/useDirections';
import { colors, space, touch } from '../theme';

/** Opened from "Breakdown help" (Reports): repair and tire services, in the BREAKDOWN context. */
export interface StopsPreset {
  kind: ServiceKind;
  context: DriverContext | null;
  /** Changes on every request, so the same preset can be applied twice. */
  nonce: number;
}

const ALL_KINDS: ServiceKind[] = ['FUEL', 'PARKING', 'REPAIR', 'TIRE', 'YARD'];
const BREAKDOWN_KINDS: ServiceKind[] = ['REPAIR', 'TIRE'];

type Organic = Extract<DirectoryItem, { type: 'ORGANIC' }>;
type Open = { type: 'SPONSORED'; id: string; context: DriverContext } | { type: 'ORGANIC'; item: Organic } | null;

/**
 * Stops & services (Phase 12): fuel, truck parking, repair, tires and container yards near the
 * truck — organic places from our directory, mixed with at most a couple of SPONSORED results,
 * each labelled and never ranked above a safety-relevant or clearly more relevant place (the
 * server ranks; the label is part of every sponsored item). Parked only: searching and browsing
 * aren't for a moving truck.
 */
export function StopsScreen({ preset = null, onShowPlan }: { preset?: StopsPreset | null; onShowPlan: () => void }) {
  return (
    <View style={styles.fill} testID="screen-Stops">
      <ParkedOnly surface="directory">
        <Directory preset={preset} onShowPlan={onShowPlan} />
      </ParkedOnly>
    </View>
  );
}

function Directory({ preset, onShowPlan }: { preset: StopsPreset | null; onShowPlan: () => void }) {
  const api = useApi();
  const { fix } = useLocation();
  const directions = useDirections();
  const [kind, setKind] = useState<ServiceKind>(preset?.kind ?? 'FUEL');
  const [context, setContext] = useState<DriverContext | null>(preset?.context ?? null);
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [result, setResult] = useState<DirectoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  const [searchNonce, setSearchNonce] = useState(0);

  // Search around the truck's position (or the default map area until there's a fix). Read
  // through a ref: a new GPS fix alone doesn't re-run the search.
  const nearRef = useRef<LngLat>({ lng: config.map.initialCenter[0], lat: config.map.initialCenter[1] });
  const hasFix = fix !== null;
  if (fix) nearRef.current = fix.location;

  useEffect(() => {
    if (!preset) return;
    setKind(preset.kind);
    setContext(preset.context);
    setOpen(null);
  }, [preset]);

  const search = useCallback(() => {
    let live = true;
    setLoading(true);
    setError(null);
    api.serviceSearch({ kind, near: nearRef.current, q: submitted || null, context }).then(
      (r) => {
        if (!live) return;
        setResult(r);
        setLoading(false);
      },
      (e: unknown) => {
        if (!live) return;
        setLoading(false);
        setError(e instanceof ApiError ? e.message : 'Couldn’t search right now — try again.');
      },
    );
    return () => {
      live = false;
    };
  }, [api, kind, submitted, context]);
  useEffect(() => search(), [search, searchNonce]);

  const goTo = (place: { facilityId: string | null; location: LngLat }) => {
    directions(place);
    onShowPlan();
  };

  if (open?.type === 'SPONSORED') {
    return (
      <SponsoredDetail
        listingId={open.id}
        context={open.context}
        onBack={() => setOpen(null)}
        onDirections={(l) => goTo({ facilityId: l.facility_id, location: l.location })}
      />
    );
  }
  if (open?.type === 'ORGANIC') return <OrganicDetail item={open.item} onBack={() => setOpen(null)} onDirections={() => goTo({ facilityId: null, location: open.item.location })} />;

  const kinds = context === 'BREAKDOWN' ? BREAKDOWN_KINDS : ALL_KINDS;
  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="stops-directory" keyboardShouldPersistTaps="handled">
      <Text style={styles.h1}>{context === 'BREAKDOWN' ? 'Breakdown help' : 'Stops & services'}</Text>
      {context === 'BREAKDOWN' ? (
        <View style={styles.row}>
          <Text style={[styles.muted, styles.flex]}>Repair and tire services near you.</Text>
          <Chip label="All stops" selected={false} onPress={() => setContext(null)} testID="stops-exit-breakdown" />
        </View>
      ) : null}
      <View style={styles.chips}>
        {kinds.map((k) => (
          <Chip key={k} label={SERVICE_KIND_TEXT[k]} selected={kind === k} onPress={() => setKind(k)} testID={`stops-kind-${k}`} />
        ))}
      </View>
      <View style={styles.row}>
        <TextInput
          style={[styles.input, styles.flex]}
          placeholder="Name or street (optional)"
          placeholderTextColor={colors.muted}
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={() => setSubmitted(query.trim())}
          returnKeyType="search"
          testID="stops-query"
        />
        <View style={styles.searchButton}>
          <Button
            label="Search"
            onPress={() => {
              setSubmitted(query.trim());
              setSearchNonce((n) => n + 1);
            }}
            testID="stops-search"
          />
        </View>
      </View>
      <Text style={styles.muted} testID="stops-near">
        {hasFix ? 'Near your truck.' : 'Near the port area — waiting for your location.'}
      </Text>
      {loading ? <Text style={styles.muted}>Searching…</Text> : null}
      {error ? (
        <Text style={styles.error} testID="stops-error">
          {error}
        </Text>
      ) : null}
      {result?.message ? (
        <Text style={styles.message} testID="stops-message">
          {result.message}
        </Text>
      ) : null}
      {result?.results.map((item) =>
        item.type === 'SPONSORED' ? (
          <SponsoredCard key={`s-${item.listing.id}`} listing={item.listing} distanceM={item.distance_m} onOpen={(l) => setOpen({ type: 'SPONSORED', id: l.id, context: l.context })} />
        ) : (
          <OrganicRow key={`o-${item.id}`} item={item} onOpen={() => setOpen({ type: 'ORGANIC', item })} />
        ),
      )}
      {result && result.attributions.length > 0 ? (
        <Text style={styles.attribution} testID="stops-attribution">
          {result.attributions.join(' · ')}
        </Text>
      ) : null}
    </ScrollView>
  );
}

function OrganicRow({ item, onOpen }: { item: Organic; onOpen: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={item.name} onPress={onOpen} style={styles.organic} testID={`directory-organic-${item.id}`}>
      <Text style={styles.name} numberOfLines={2}>
        {item.name}
      </Text>
      {item.safety_relevant ? (
        <Text style={styles.safety} testID={`directory-safety-${item.id}`}>
          Truck parking / rest area — a legal place to stop
        </Text>
      ) : null}
      <Text style={styles.muted}>{[formatDistance(item.distance_m), item.address].filter(Boolean).join(' · ')}</Text>
    </Pressable>
  );
}

function OrganicDetail({ item, onBack, onDirections }: { item: Organic; onBack: () => void; onDirections: () => void }) {
  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="organic-detail">
      <Pressable accessibilityRole="button" onPress={onBack} style={styles.back} testID="organic-detail-back">
        <Text style={styles.backText}>‹ Back</Text>
      </Pressable>
      <Text style={styles.h1}>{item.name}</Text>
      <Text style={styles.muted}>{[formatDistance(item.distance_m), item.address].filter(Boolean).join(' · ')}</Text>
      {item.attributes.map((a) => (
        <View key={a.key} style={styles.attr} testID={`organic-attr-${a.key}`}>
          <Text style={styles.text}>
            {TRUCK_ATTRIBUTE_TEXT[a.key]}: {typeof a.value === 'boolean' ? (a.value ? 'Yes' : 'No') : String(a.value)}
          </Text>
          <Text style={styles.muted}>{a.label}</Text>
        </View>
      ))}
      <Button label="Directions" onPress={onDirections} testID="organic-directions" />
      <Text style={styles.attribution}>{[item.source.name, item.source.attribution].filter(Boolean).join(' · ')}</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  flex: { flex: 1 },
  content: { padding: space.md, gap: space.sm },
  h1: { color: colors.text, fontSize: 22, fontWeight: '800' },
  chips: { flexDirection: 'row', flexWrap: 'wrap' },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  input: { backgroundColor: colors.surface, color: colors.text, fontSize: 16, minHeight: touch.minTarget, borderRadius: 10, paddingHorizontal: space.sm },
  searchButton: { width: 110, flexDirection: 'row' },
  muted: { color: colors.muted, fontSize: 14 },
  text: { color: colors.text, fontSize: 16 },
  error: { color: colors.danger, fontSize: 15 },
  message: { color: colors.text, fontSize: 15, backgroundColor: colors.surface, borderRadius: 10, padding: space.sm },
  organic: { minHeight: touch.minTarget, backgroundColor: colors.surface, borderRadius: 12, padding: space.sm, gap: 2 },
  name: { color: colors.text, fontSize: 17, fontWeight: '700' },
  safety: { color: colors.ok, fontSize: 14, fontWeight: '600' },
  attr: { backgroundColor: colors.surface, borderRadius: 10, padding: space.sm },
  attribution: { color: colors.muted, fontSize: 12, marginTop: space.sm },
  back: { minHeight: touch.minTarget, justifyContent: 'center' },
  backText: { color: colors.accent, fontSize: 17, fontWeight: '700' },
});
