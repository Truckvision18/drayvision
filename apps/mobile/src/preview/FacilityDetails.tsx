import type { DestinationPreview, FacilityConditions, NavigationTarget } from '@drayvision/shared';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors, space } from '../theme';
import { ageText } from './format';

/** Where navigation goes, in plain words (Phase 9). */
export function EntranceTarget({ target }: { target: NavigationTarget }) {
  const tone = target.kind === 'VERIFIED_ENTRANCE' ? styles.ok : target.kind === 'ADDRESS_POINT' ? styles.warn : styles.danger;
  return (
    <View testID={`entrance-target-${target.kind}`}>
      <Text style={[styles.strong, tone]}>{target.kind === 'VERIFIED_ENTRANCE' ? `Verified truck entrance · ${target.street}` : target.kind === 'ADDRESS_POINT' ? 'Truck entrance not verified' : 'No truck entrance on file'}</Text>
      <Text style={styles.text} testID="entrance-target-message">
        {target.message}
      </Text>
      {target.kind !== 'VERIFIED_ENTRANCE' ? (
        <Text style={styles.muted} testID="entrance-contribute-hint">
          After you arrive and park, you can mark where trucks actually enter — it helps the next driver.
        </Text>
      ) : null}
    </View>
  );
}

const VALIDATION = { UNVALIDATED: 'Not yet validated', CONFIRMED: 'Confirmed', DISPUTED: 'Disputed' } as const;

/** Recent driver-reported conditions, each with its age and validation state — or "No data — we won't guess". */
export function Conditions({ conditions }: { conditions: FacilityConditions }) {
  if (conditions.status === 'NO_DATA') {
    return (
      <Text style={styles.muted} testID="conditions-no-data">
        {conditions.message}
      </Text>
    );
  }
  return (
    <View style={styles.list}>
      {conditions.reports.map((r) => (
        <View key={r.id} testID={`condition-${r.kind}`}>
          <Text style={styles.strong}>{r.summary}</Text>
          <Text style={styles.muted}>
            {ageText(r.age_s)} · {VALIDATION[r.validation]} · {r.source}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** Receiving office, staging area, docks, parking and notes — what the facility record holds, nothing invented. */
export function FacilityNotes({ facility }: { facility: DestinationPreview['facility'] }) {
  const rows: Array<[string, string]> = [];
  if (facility.receiving_office) rows.push(['Receiving office', facility.receiving_office.description]);
  if (facility.staging_area) rows.push(['Staging area', facility.staging_area.description]);
  if (facility.docks.length > 0) rows.push(['Loading docks', facility.docks.map((d) => (d.notes ? `${d.label} (${d.notes})` : d.label)).join(', ')]);
  if (facility.parking) rows.push(['Parking', facility.parking.description]);
  for (const n of facility.notes) rows.push([n.source === 'UNVERIFIED' ? 'Note (unverified)' : 'Note', n.text]);
  if (facility.requires_twic) rows.push(['Access', 'TWIC card required']);
  if (rows.length === 0) {
    return (
      <Text style={styles.muted} testID="facility-notes-empty">
        No facility notes yet.
      </Text>
    );
  }
  return (
    <View style={styles.list} testID="facility-notes">
      {rows.map(([k, v], i) => (
        <Text key={`${k}-${i}`} style={styles.text}>
          <Text style={styles.strong}>{k}: </Text>
          {v}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: space.sm },
  strong: { color: colors.text, fontSize: 16, fontWeight: '700' },
  text: { color: colors.text, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 15 },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  danger: { color: colors.danger },
});
