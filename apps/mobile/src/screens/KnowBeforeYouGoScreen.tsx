import type { EntranceDispute } from '@drayvision/shared';
import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { RouteCameras } from '../cameras/RouteCameras';
import { NoSafeRoute } from '../components/NoSafeRoute';
import { PlanningOnlyNotice } from '../components/PlanningOnlyNotice';
import { TollLine } from '../components/TollLine';
import { Button } from '../components/ui';
import { useNav } from '../navigation/NavContext';
import { activeRoute, canGuide, type NavState } from '../navigation/navState';
import { AddWhatYouKnow } from '../contrib/AddWhatYouKnow';
import { PortMoveBlock } from '../port/PortMoveBlock';
import { DriverPhotos } from '../preview/DriverPhotos';
import { AerialPreview } from '../preview/AerialPreview';
import { useDestination } from '../preview/DestinationContext';
import { DestinationSearch } from '../preview/DestinationSearch';
import { Conditions, EntranceTarget, FacilityNotes } from '../preview/FacilityDetails';
import { StreetImages } from '../preview/StreetImages';
import { useProfiles } from '../profiles/ProfileContext';
import { useTollConsent } from '../tolls/TollConsentContext';
import { colors, space } from '../theme';

/**
 * Know Before You Go (Phase 9): one pre-trip screen with the whole picture, then ONE action.
 *  1. Verified truck entrance + the Destination Preview (how navigation targets it, street-level
 *     imagery, aerial view, verified driver photos, facility notes). At a port terminal (Phase 11)
 *     also the chosen move, its process, the gate wait with its confidence, gate hours and the
 *     optional per-trip wait sharing.
 *  2. Route restrictions / warnings (Phase 5 safety result for the chosen route)
 *  3. Toll estimate + when it was computed (Phase 6)
 *  4. Reported facility conditions, each with age + validation state
 *  5. Cameras near the destination / port approach (Phase 8, rights permitting)
 *  → Start Navigation
 * Nothing here needs touching while driving: the screen is replaced by navigation once the truck
 * moves, and the imagery is parked-only through the shared gate.
 */
export function KnowBeforeYouGoScreen() {
  const { state, dispatch } = useNav();
  const { consent } = useTollConsent();
  const { completeness } = useProfiles();
  const dest = useDestination();
  const route = activeRoute(state);
  const preview = dest.preview;
  const targetNoun = preview?.target.kind === 'VERIFIED_ENTRANCE' ? 'entrance' : 'address';
  // Phase 14: Start only on a route the server cleared for turn-by-turn.
  const canStart = state.phase === 'previewing' && route !== null && route.safety_result.status !== 'REJECT' && canGuide(route);
  const [contributing, setContributing] = useState(false);

  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.content} testID="screen-KnowBeforeYouGo">
      <Text style={styles.h1} accessibilityRole="header">
        Know Before You Go
      </Text>

      <Section n={1} title="Truck entrance & preview" testID="kbyg-entrance">
        {preview ? (
          <View style={styles.stack}>
            <View style={styles.row}>
              <View style={styles.grow}>
                <Text style={styles.name}>{preview.facility.name}</Text>
                <Text style={styles.muted}>{preview.facility.street_address}</Text>
              </View>
              <Button label="Change" kind="secondary" onPress={dest.clear} testID="kbyg-change-destination" />
            </View>
            {preview.entrance_disputes.length > 0 ? <Disputes disputes={preview.entrance_disputes} /> : null}
            <EntranceTarget target={preview.target} />
            {preview.port ? <PortMoveBlock facilityId={preview.facility.id} port={preview.port} wait={preview.wait} /> : null}
            <Sub title="Street level">
              <StreetImages street={preview.street_level} targetNoun={targetNoun} />
            </Sub>
            <Sub title="Aerial view">
              <AerialPreview aerial={preview.aerial} />
            </Sub>
            <Sub title="Verified driver photos">
              <DriverPhotos photos={preview.driver_photos} />
            </Sub>
            <Sub title="Facility notes">
              <FacilityNotes facility={preview.facility} />
            </Sub>
            <Sub title="At the facility?">
              {contributing ? (
                <AddWhatYouKnow preview={preview} onSent={() => void dest.refresh()} />
              ) : (
                <Button label="Add what you know" kind="secondary" onPress={() => setContributing(true)} testID="kbyg-add-what-you-know" />
              )}
            </Sub>
          </View>
        ) : (
          <>
            <DestinationSearch onPreview={(id) => void dest.previewFacility(id)} busy={dest.status === 'loading'} />
            {dest.error ? (
              <Text style={styles.error} testID="kbyg-preview-error">
                {dest.error}
              </Text>
            ) : null}
          </>
        )}
      </Section>

      <Section n={2} title="Route restrictions & warnings" testID="kbyg-safety">
        <RouteSafety state={state} profileComplete={completeness?.complete === true} />
      </Section>

      <Section n={3} title="Tolls" testID="kbyg-tolls">
        {route ? (
          <>
            <TollLine toll={route.toll} consent={consent} />
            {route.toll.status === 'NOT_REQUESTED' && consent !== 'declined' ? <Text style={styles.muted}>Turn on toll estimates on the Trucks tab.</Text> : null}
            <Text style={styles.muted}>An estimate, not a guaranteed charge: the agency, vehicle class and how you pay decide the actual toll.</Text>
          </>
        ) : (
          <Text style={styles.muted}>Shown once the route is planned.</Text>
        )}
      </Section>

      <Section n={4} title="Reported conditions" testID="kbyg-conditions">
        {preview ? <Conditions conditions={preview.conditions} /> : <Text style={styles.muted}>Preview a facility to see what drivers report there.</Text>}
      </Section>

      <Section n={5} title="Cameras near the destination" testID="kbyg-cameras">
        {route ? <RouteCameras route={route} fromAlongM={0} /> : <Text style={styles.muted}>Shown once the route is planned.</Text>}
      </Section>

      {state.phase === 'previewing' ? <PlanningOnlyNotice route={route} testID="kbyg-planning-only" /> : null}
      <Button label="Start Navigation" onPress={() => dispatch({ type: 'START' })} disabled={!canStart} testID="kbyg-start" />
    </ScrollView>
  );
}

/** Entrances a driver reported as moved, closed or wrong: navigation doesn't use them until a reviewer decides. */
function Disputes({ disputes }: { disputes: EntranceDispute[] }) {
  return (
    <View style={styles.dispute} testID="entrance-disputes">
      {disputes.map((d) => (
        <Text key={d.entrance_id} style={styles.disputeText} testID={`entrance-dispute-${d.entrance_id}`}>
          {d.message}
        </Text>
      ))}
    </View>
  );
}

function RouteSafety({ state, profileComplete }: { state: NavState; profileComplete: boolean }) {
  if (state.phase === 'no-safe-route') return <NoSafeRoute message={state.message} hazards={state.hazards} />;
  if (state.phase === 'planning') return <Text style={styles.muted}>Finding a truck-safe route…</Text>;
  if (state.phase === 'error') return <Text style={styles.error}>{state.message}</Text>;
  const route = activeRoute(state);
  if (!route) {
    return <Text style={styles.muted}>{profileComplete ? 'Shown once the route is planned.' : 'Complete your truck profile (Trucks tab) to plan this trip.'}</Text>;
  }
  const v = route.safety_result;
  return (
    <View style={styles.stack} testID={`kbyg-safety-${v.status}`}>
      <Text style={[styles.strong, v.status === 'PASS' ? styles.ok : styles.warn]}>
        {v.status === 'PASS' ? 'Checked for your truck: no restrictions on this route in our data.' : `${v.warnings.length} caution${v.warnings.length === 1 ? '' : 's'} on this route:`}
      </Text>
      {v.warnings.map((w) => (
        <Text key={w.hazard_id} style={styles.text}>
          • {w.reason}
        </Text>
      ))}
      <Text style={styles.muted}>{v.notice}</Text>
    </View>
  );
}

function Section({ n, title, testID, children }: { n: number; title: string; testID: string; children: React.ReactNode }) {
  return (
    <View style={styles.section} testID={testID}>
      <Text style={styles.h2} accessibilityRole="header">
        {n} · {title}
      </Text>
      {children}
    </View>
  );
}

function Sub({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.sub}>
      <Text style={styles.h3}>{title}</Text>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.md, gap: space.md },
  h1: { color: colors.text, fontSize: 24, fontWeight: '800' },
  section: { backgroundColor: colors.surface, borderRadius: 12, padding: space.md, gap: space.sm },
  h2: { color: colors.text, fontSize: 19, fontWeight: '700' },
  sub: { gap: space.xs, marginTop: space.sm },
  h3: { color: colors.text, fontSize: 16, fontWeight: '700' },
  stack: { gap: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  grow: { flex: 1, minWidth: 0 },
  name: { color: colors.text, fontSize: 18, fontWeight: '700' },
  strong: { color: colors.text, fontSize: 16, fontWeight: '700' },
  text: { color: colors.text, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 15 },
  error: { color: colors.danger, fontSize: 15 },
  ok: { color: colors.ok },
  warn: { color: colors.warn },
  dispute: { borderLeftWidth: 4, borderLeftColor: colors.warn, paddingLeft: space.sm, gap: space.xs },
  disputeText: { color: colors.text, fontSize: 16, fontWeight: '600' },
});
