import React, { useEffect, useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import {
  ADVERTISER_CATEGORY_TEXT,
  TRUCK_ATTRIBUTE_TEXT,
  type DriverContext,
  type InquiryKind,
  type SponsoredListing,
  type SponsoredListingDetail,
  type TruckAttribute,
} from '@drayvision/shared';
import { useApi } from '../api/ApiContext';
import { ApiError } from '../api/client';
import { Button } from '../components/ui';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space, touch } from '../theme';
import { COMPACT_WIDTH } from './SponsoredCard';
import { SponsoredBadge } from './SponsoredBadge';

const value = (a: TruckAttribute): string => (typeof a.value === 'boolean' ? (a.value ? 'Yes' : 'No') : String(a.value));

/**
 * The advertiser detail page (Phase 12): business info, location, truck-relevant attributes —
 * each with who says so ("Advertiser says" until DrayVision verifies it) — and the disclosure
 * that it's a paid placement that changes nothing about the route, safety checks or estimates.
 *
 * Call / Directions are counted for the advertiser as totals (never who or where). Directions
 * plans an ordinary truck route there: no shortcut around the safety checks.
 */
export function SponsoredDetail({
  listingId,
  context,
  onBack,
  onDirections,
}: {
  listingId: string;
  context: DriverContext;
  onBack: () => void;
  onDirections: (listing: SponsoredListing) => void;
}) {
  return (
    <ParkedOnly surface="sponsored">
      <DetailBody listingId={listingId} context={context} onBack={onBack} onDirections={onDirections} />
    </ParkedOnly>
  );
}

function DetailBody({ listingId, context, onBack, onDirections }: { listingId: string; context: DriverContext; onBack: () => void; onDirections: (l: SponsoredListing) => void }) {
  const api = useApi();
  const { width } = useWindowDimensions();
  const compact = width < COMPACT_WIDTH;
  const [detail, setDetail] = useState<SponsoredListingDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    api.sponsoredListing(listingId, context).then(
      (d) => live && setDetail(d),
      (e: unknown) => live && setError(e instanceof ApiError && e.status === 404 ? 'This sponsored place isn’t available any more.' : 'Couldn’t load this place — try again.'),
    );
    return () => {
      live = false;
    };
  }, [api, listingId, context]);

  // Counted as a total for the advertiser; the call / directions go ahead whatever the API says.
  const inquire = (kind: InquiryKind) => void api.sponsoredInquiry(listingId, { kind, context }).catch(() => undefined);

  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="sponsored-detail">
      <Pressable accessibilityRole="button" onPress={onBack} style={styles.back} testID="sponsored-detail-back">
        <Text style={styles.backText}>‹ Back</Text>
      </Pressable>
      {error ? (
        <Text style={styles.error} testID="sponsored-detail-error">
          {error}
        </Text>
      ) : null}
      {!detail && !error ? <Text style={styles.muted}>Loading…</Text> : null}
      {detail ? (
        <>
          <View style={compact ? styles.stack : styles.row} testID="sponsored-detail-head">
            <SponsoredBadge label={detail.listing.label} testID="sponsored-detail-label" />
            <Text style={styles.category}>{ADVERTISER_CATEGORY_TEXT[detail.listing.category]}</Text>
          </View>
          <Text style={styles.h1} testID="sponsored-detail-name">
            {detail.listing.business_name}
          </Text>
          <Text style={styles.why} testID="sponsored-detail-why">
            {detail.listing.why}
          </Text>
          <Text style={styles.text}>{detail.listing.address}</Text>
          {detail.listing.description ? <Text style={styles.text}>{detail.listing.description}</Text> : null}

          <Text style={styles.h2}>Truck details</Text>
          {detail.listing.attributes.length === 0 ? <Text style={styles.muted}>The advertiser hasn’t listed any truck details.</Text> : null}
          {detail.listing.attributes.map((a) => (
            <View key={a.key} style={styles.attr} testID={`attr-${a.key}`}>
              <Text style={styles.text}>
                {TRUCK_ATTRIBUTE_TEXT[a.key]}: {value(a)}
              </Text>
              <Text style={[styles.basis, a.basis === 'VERIFIED' ? styles.verified : null]} testID={`attr-basis-${a.key}`}>
                {a.label}
              </Text>
            </View>
          ))}
          {detail.listing.attributes.length > 0 ? <Text style={styles.muted}>{detail.attributes_note}</Text> : null}

          <View style={styles.actions}>
            {detail.listing.phone ? (
              <Button
                label="Call"
                onPress={() => {
                  inquire('CALL');
                  void Linking.openURL(`tel:${detail.listing.phone!.replace(/[^\d+]/g, '')}`);
                }}
                testID="sponsored-call"
              />
            ) : null}
            <Button
              label="Directions"
              kind="secondary"
              onPress={() => {
                inquire('DIRECTIONS');
                onDirections(detail.listing);
              }}
              testID="sponsored-directions"
            />
          </View>
          {detail.listing.website_url ? (
            <Button label="Website" kind="secondary" onPress={() => void Linking.openURL(detail.listing.website_url!)} testID="sponsored-website" />
          ) : null}
          <Text style={styles.disclosure} testID="sponsored-disclosure">
            {detail.disclosure}
          </Text>
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.md, gap: space.sm },
  back: { minHeight: touch.minTarget, justifyContent: 'center' },
  backText: { color: colors.accent, fontSize: 17, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  stack: { flexDirection: 'column', alignItems: 'flex-start', gap: space.xs },
  category: { color: colors.muted, fontSize: 15 },
  h1: { color: colors.text, fontSize: 22, fontWeight: '800' },
  h2: { color: colors.text, fontSize: 18, fontWeight: '700', marginTop: space.sm },
  why: { color: colors.sponsored, fontSize: 15 },
  text: { color: colors.text, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 14 },
  error: { color: colors.danger, fontSize: 16 },
  attr: { backgroundColor: colors.surface, borderRadius: 10, padding: space.sm },
  basis: { color: colors.muted, fontSize: 13, marginTop: 2 },
  verified: { color: colors.ok },
  actions: { flexDirection: 'row', gap: space.sm, marginTop: space.sm },
  disclosure: { color: colors.muted, fontSize: 13, marginTop: space.md },
});
