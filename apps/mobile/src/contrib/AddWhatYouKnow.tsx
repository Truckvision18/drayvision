import {
  CONDITION_KIND_TEXT,
  PHOTO_LABEL_TEXT,
  PHOTO_REMINDER,
  type ConditionKind,
  type ContributorStatus,
  type DestinationPreview,
  type LngLat,
  type PhotoLabel,
  type PublicContribution,
  type ValidationVerdict,
} from '@drayvision/shared';
import React, { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, TextInput, View } from 'react-native';
import { useApi } from '../api/ApiContext';
import { ApiError } from '../api/client';
import { Button, Chip } from '../components/ui';
import { useLocation } from '../location/LocationContext';
import { PinPicker } from '../map/PinPicker';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space } from '../theme';
import { takePhoto } from './camera';
import { dayText, sentText } from './format';

type Mode = 'menu' | 'photo' | 'note' | 'condition' | 'confirm';

const LABELS: PhotoLabel[] = [
  'TRUCK_ENTRANCE',
  'SECURITY_GATE',
  'RECEIVING_OFFICE',
  'STAGING_AREA',
  'LOADING_DOCKS',
  'PARKING_AVAILABLE',
  'NO_OVERNIGHT_PARKING',
  'ENTRANCE_MOVED_CLOSED',
  'OTHER',
];
const CONDITIONS: ConditionKind[] = ['ENTRANCE_BLOCKED', 'CONSTRUCTION', 'UNUSUAL_WAIT'];
const WAITS = [30, 60, 90, 120, 180];

const errorText = (e: unknown): string => (e instanceof ApiError ? e.message : 'Couldn’t send that — check your connection and try again.');

interface FormProps {
  onDone: (text: string) => void;
  onError: (text: string) => void;
  onCancel: () => void;
}

/**
 * "Add what you know" (Phase 10): photos, notes, conditions and confirmations for the previewed
 * facility. Parked only, through the shared gate: nothing here mounts, fetches or opens the
 * camera while the truck may be moving. Everything sent is input to moderation or to other
 * drivers' confirmations; none of it changes navigation on its own until it is verified.
 */
export function AddWhatYouKnow({ preview, onSent }: { preview: DestinationPreview; onSent?: () => void }) {
  return (
    <ParkedOnly surface="uploads">
      <Panel preview={preview} {...(onSent ? { onSent } : {})} />
    </ParkedOnly>
  );
}

function Panel({ preview, onSent }: { preview: DestinationPreview; onSent?: () => void }) {
  const api = useApi();
  const [status, setStatus] = useState<ContributorStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('menu');
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    api.contributorStatus().then(
      (s) => live && setStatus(s),
      (e: unknown) => live && setLoadError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [api]);

  if (loadError) {
    return (
      <Text style={styles.error} testID="contrib-error">
        {loadError}
      </Text>
    );
  }
  if (!status) return <Text style={styles.muted}>Loading…</Text>;
  if (!status.contributions_enabled) {
    return (
      <Text style={styles.muted} testID="contrib-disabled">
        Driver contributions aren’t open yet.
      </Text>
    );
  }
  if (status.contributor.state === 'SUSPENDED') {
    return (
      <Text style={styles.error} testID="contrib-suspended">
        This account can’t contribute right now. Contact support if you think that’s a mistake.
      </Text>
    );
  }

  const open = (m: Mode) => () => {
    setOutcome(null);
    setMode(m);
  };
  const form: FormProps = {
    onDone: (text) => {
      setOutcome({ ok: true, text });
      setMode('menu');
      onSent?.();
    },
    onError: (text) => setOutcome({ ok: false, text }),
    onCancel: () => setMode('menu'),
  };

  return (
    <View style={styles.stack} testID="add-what-you-know">
      {outcome ? (
        <Text style={[styles.outcome, { color: outcome.ok ? colors.ok : colors.danger }]} testID="contrib-outcome">
          {outcome.text}
        </Text>
      ) : null}
      {mode === 'menu' ? (
        <View style={styles.stack}>
          <View style={styles.row}>
            <Button label="Add a photo" kind="secondary" onPress={open('photo')} testID="contrib-photo" />
            <Button label="Add a note" kind="secondary" onPress={open('note')} testID="contrib-note" />
          </View>
          <View style={styles.row}>
            <Button label="Report a condition" kind="secondary" onPress={open('condition')} testID="contrib-condition" />
            <Button label="Confirm what’s here" kind="secondary" onPress={open('confirm')} testID="contrib-confirm" />
          </View>
        </View>
      ) : null}
      {mode === 'photo' ? <PhotoForm preview={preview} photosEnabled={status.photos_enabled} {...form} /> : null}
      {mode === 'note' ? <NoteForm facilityId={preview.facility.id} {...form} /> : null}
      {mode === 'condition' ? <ConditionForm facilityId={preview.facility.id} {...form} /> : null}
      {mode === 'confirm' ? <ConfirmForm preview={preview} status={status} {...form} /> : null}
    </View>
  );
}

// ---- photo ----------------------------------------------------------------------------------

function PhotoForm({ preview, photosEnabled, onDone, onError, onCancel }: FormProps & { preview: DestinationPreview; photosEnabled: boolean }) {
  const api = useApi();
  const { fix } = useLocation();
  const facility = preview.facility;
  const [labels, setLabels] = useState<PhotoLabel[]>([]);
  const [pin, setPin] = useState<LngLat | null>(null);
  const [street, setStreet] = useState('');
  const [entranceId, setEntranceId] = useState<string | null>(preview.target.entrance_id);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  if (!photosEnabled) {
    return (
      <View style={styles.stack}>
        <Text style={styles.text} testID="photos-paused">
          Photo uploads are paused: automatic face and licence-plate blurring isn’t set up yet. You can still add a note or report a condition.
        </Text>
        <Button label="Back" kind="secondary" onPress={onCancel} testID="photo-back" />
      </View>
    );
  }

  const toggle = (l: PhotoLabel) => setLabels((cur) => (cur.includes(l) ? cur.filter((x) => x !== l) : cur.length >= 4 ? cur : [...cur, l]));
  const entrancePhoto = labels.includes('TRUCK_ENTRANCE');
  const moved = labels.includes('ENTRANCE_MOVED_CLOSED');
  const pinAllowed = entrancePhoto || moved;
  const pinCenter = pin ?? fix?.location ?? preview.target.coords ?? facility.address_location ?? facility.truck_entrances[0]?.coords ?? null;
  const missing =
    labels.length === 0
      ? 'Choose what the photo shows.'
      : entrancePhoto && !pin
        ? 'Tap the map where trucks enter.'
        : pinAllowed && pin && street.trim() === ''
          ? 'Enter the street the entrance is on.'
          : labels.includes('OTHER') && note.trim() === ''
            ? 'Say what the photo shows.'
            : null;

  async function capture() {
    if (missing) return;
    setBusy(true);
    setRefusal(null);
    try {
      const where = fix?.location ?? null;
      // No-photo zones are checked BEFORE the camera opens: a refusal never opens it.
      const policy = await api.photoPolicy(facility.id, where);
      if (!policy.allowed) {
        setRefusal(policy.message);
        return;
      }
      const shot = await takePhoto();
      if (shot.kind === 'cancelled') return;
      if (shot.kind === 'error') {
        onError(shot.message);
        return;
      }
      const c = await api.submitPhoto({
        facility_id: facility.id,
        labels,
        pin: pinAllowed ? pin : null,
        entrance_street: pinAllowed && pin ? street.trim() : null,
        entrance_id: moved ? entranceId : null,
        note: note.trim() || null,
        captured_at: shot.photo.capturedAt,
        image_base64: shot.photo.base64,
        taken_at: where,
        vehicle_state: 'PARKED',
      });
      onDone(sentText(c));
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.stack} testID="photo-form">
      <Text style={styles.h3}>Add a photo</Text>
      <Text style={styles.muted} testID="photo-reminder">
        {PHOTO_REMINDER}
      </Text>
      <Text style={styles.label}>What does it show? (up to 4)</Text>
      <View style={styles.wrap}>
        {LABELS.map((l) => (
          <Chip key={l} label={PHOTO_LABEL_TEXT[l]} selected={labels.includes(l)} onPress={() => toggle(l)} testID={`photo-label-${l}`} />
        ))}
      </View>
      {moved && facility.truck_entrances.length > 0 ? (
        <>
          <Text style={styles.label}>Which entrance moved or closed?</Text>
          <View style={styles.wrap}>
            {facility.truck_entrances.map((e) => (
              <Chip key={e.id} label={e.street} selected={entranceId === e.id} onPress={() => setEntranceId(e.id)} testID={`moved-entrance-${e.id}`} />
            ))}
          </View>
        </>
      ) : null}
      {pinAllowed && pinCenter ? (
        <>
          <Text style={styles.label}>{entrancePhoto ? 'Tap the map where trucks enter.' : 'Where do trucks enter now? Tap the map (optional).'}</Text>
          <PinPicker center={pinCenter} pin={pin} onChange={setPin} />
          <TextInput
            style={styles.input}
            placeholder="Street the entrance is on"
            placeholderTextColor={colors.muted}
            value={street}
            onChangeText={setStreet}
            testID="entrance-street"
          />
        </>
      ) : null}
      <TextInput
        style={styles.input}
        placeholder={labels.includes('OTHER') ? 'What does the photo show?' : 'Anything else (optional)'}
        placeholderTextColor={colors.muted}
        value={note}
        onChangeText={setNote}
        testID="photo-note"
      />
      {refusal ? (
        <Text style={styles.error} testID="photo-refused">
          {refusal}
        </Text>
      ) : null}
      {missing ? (
        <Text style={styles.muted} testID="photo-missing">
          {missing}
        </Text>
      ) : null}
      <View style={styles.row}>
        <Button label="Back" kind="secondary" onPress={onCancel} testID="photo-back" />
        <Button label={busy ? 'Sending…' : 'Take photo'} onPress={() => void capture()} disabled={!!missing || busy} testID="photo-take" />
      </View>
    </View>
  );
}

// ---- note -----------------------------------------------------------------------------------

function NoteForm({ facilityId, onDone, onError, onCancel }: FormProps & { facilityId: string }) {
  const api = useApi();
  const [hours, setHours] = useState('');
  const [checkIn, setCheckIn] = useState('');
  const [staging, setStaging] = useState('');
  const [free, setFree] = useState('');
  const [busy, setBusy] = useState(false);
  const value = (s: string) => s.trim() || null;
  const ready = [hours, checkIn, staging, free].some((s) => s.trim() !== '');

  async function send() {
    setBusy(true);
    try {
      const c = await api.submitNote({
        facility_id: facilityId,
        hours_observed: value(hours),
        check_in_procedure: value(checkIn),
        staging_wait: value(staging),
        free_text: value(free),
        observed_at: null,
        vehicle_state: 'PARKED',
      });
      onDone(sentText(c));
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const field = (placeholder: string, v: string, set: (s: string) => void, testID: string) => (
    <TextInput style={styles.input} placeholder={placeholder} placeholderTextColor={colors.muted} value={v} onChangeText={set} testID={testID} />
  );
  return (
    <View style={styles.stack} testID="note-form">
      <Text style={styles.h3}>Add a note</Text>
      {field('Hours you saw (e.g. gate opens 6 am)', hours, setHours, 'note-hours')}
      {field('How check-in works', checkIn, setCheckIn, 'note-check-in')}
      {field('Staging / wait', staging, setStaging, 'note-staging')}
      {field('Anything else', free, setFree, 'note-free')}
      <View style={styles.row}>
        <Button label="Back" kind="secondary" onPress={onCancel} testID="note-back" />
        <Button label={busy ? 'Sending…' : 'Send note'} onPress={() => void send()} disabled={!ready || busy} testID="note-send" />
      </View>
    </View>
  );
}

// ---- condition ------------------------------------------------------------------------------

function ConditionForm({ facilityId, onDone, onError, onCancel }: FormProps & { facilityId: string }) {
  const api = useApi();
  const [kind, setKind] = useState<ConditionKind | null>(null);
  const [wait, setWait] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = kind !== null && (kind !== 'UNUSUAL_WAIT' || wait !== null);

  async function send() {
    if (!kind || !ready) return;
    setBusy(true);
    try {
      const c = await api.reportCondition(facilityId, { kind, wait_minutes: kind === 'UNUSUAL_WAIT' ? wait : null, note: null, vehicle_state: 'PARKED' });
      onDone(sentText(c));
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.stack} testID="condition-form">
      <Text style={styles.h3}>Report a condition</Text>
      <View style={styles.wrap}>
        {CONDITIONS.map((k) => (
          <Chip key={k} label={CONDITION_KIND_TEXT[k]} selected={kind === k} onPress={() => setKind(k)} testID={`condition-kind-${k}`} />
        ))}
      </View>
      {kind === 'UNUSUAL_WAIT' ? (
        <>
          <Text style={styles.label}>About how long?</Text>
          <View style={styles.wrap}>
            {WAITS.map((m) => (
              <Chip key={m} label={m >= 180 ? '3 h or more' : `${m} min`} selected={wait === m} onPress={() => setWait(m)} testID={`condition-wait-${m}`} />
            ))}
          </View>
        </>
      ) : null}
      <Text style={styles.muted}>Other drivers see this as “not yet validated” until someone else reports it too. It expires on its own.</Text>
      <View style={styles.row}>
        <Button label="Back" kind="secondary" onPress={onCancel} testID="condition-back" />
        <Button label={busy ? 'Sending…' : 'Send'} onPress={() => void send()} disabled={!ready || busy} testID="condition-send" />
      </View>
    </View>
  );
}

// ---- confirm (validation) -------------------------------------------------------------------

const VERDICT_THANKS: Record<ValidationVerdict, string> = {
  ENTRANCE_CORRECT: 'Thanks — your confirmation is counted.',
  ENTRANCE_WRONG: 'Thanks — a reviewer will check it. Until they do, navigation won’t send trucks to that entrance.',
  PHOTO_OUTDATED: 'Thanks — a reviewer will check whether the photo is still right.',
};

function ConfirmForm({ preview, status, onDone, onError, onCancel }: FormProps & { preview: DestinationPreview; status: ContributorStatus }) {
  const api = useApi();
  const established = status.contributor.state === 'ESTABLISHED';
  const facilityId = preview.facility.id;
  const [open, setOpen] = useState<{ contributions: PublicContribution[]; message: string | null } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!established) return;
    let live = true;
    api.openForValidation(facilityId).then(
      (o) => live && setOpen(o),
      (e: unknown) => live && onError(errorText(e)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per facility
  }, [api, facilityId, established]);

  if (!established) {
    return (
      <View style={styles.stack}>
        <Text style={styles.text} testID="confirm-not-established">
          You can confirm entrances once a moderator has approved one of your contributions.
        </Text>
        <Button label="Back" kind="secondary" onPress={onCancel} testID="confirm-back" />
      </View>
    );
  }

  const send = async (fn: () => Promise<unknown>, verdict: ValidationVerdict) => {
    setBusy(true);
    try {
      await fn();
      onDone(VERDICT_THANKS[verdict]);
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const t = preview.target;
  const entranceVerdict = (verdict: ValidationVerdict) => () =>
    void send(() => api.validateEntrance(facilityId, t.entrance_id!, { verdict, note: null, vehicle_state: 'PARKED' }), verdict);
  const contributionVerdict = (id: string, verdict: ValidationVerdict) =>
    void send(() => api.validateContribution(id, { verdict, note: null, vehicle_state: 'PARKED' }), verdict);

  return (
    <View style={styles.stack} testID="confirm-form">
      <Text style={styles.h3}>Confirm what’s here</Text>
      {t.kind === 'VERIFIED_ENTRANCE' && t.entrance_id ? (
        <View style={styles.stack} testID="confirm-entrance">
          <Text style={styles.text}>Do trucks enter on {t.street}?</Text>
          <View style={styles.row}>
            <Button label="Entrance correct" onPress={entranceVerdict('ENTRANCE_CORRECT')} disabled={busy} testID="confirm-entrance-correct" />
            <Button label="Entrance wrong" kind="danger" onPress={entranceVerdict('ENTRANCE_WRONG')} disabled={busy} testID="confirm-entrance-wrong" />
          </View>
        </View>
      ) : null}
      {(open?.contributions ?? []).map((c) => (
        <OpenItem key={c.id} c={c} disabled={busy} onVerdict={(v) => contributionVerdict(c.id, v)} />
      ))}
      {open?.message ? (
        <Text style={styles.muted} testID="confirm-open-message">
          {open.message}
        </Text>
      ) : null}
      <Button label="Back" kind="secondary" onPress={onCancel} testID="confirm-back" />
    </View>
  );
}

/** Another driver's entrance pin waiting for confirmations: blurred photo from our API, no contributor identity. */
function OpenItem({ c, disabled, onVerdict }: { c: PublicContribution; disabled: boolean; onVerdict: (v: ValidationVerdict) => void }) {
  const api = useApi();
  const source = c.image_path ? api.contributionPhotoSource(c.image_path) : null;
  return (
    <View style={styles.card} testID={`open-${c.id}`}>
      {source ? <Image source={source} style={styles.photo} resizeMode="cover" accessibilityLabel="Driver photo" testID={`open-photo-${c.id}`} /> : null}
      <Text style={styles.strong}>
        {c.labels.map((l) => PHOTO_LABEL_TEXT[l]).join(', ')}
        {c.entrance_street ? ` · ${c.entrance_street}` : ''}
      </Text>
      <Text style={styles.muted}>
        Taken {dayText(c.captured_at)} · {c.confirmations} confirmation{c.confirmations === 1 ? '' : 's'} so far
      </Text>
      <View style={styles.row}>
        <Button label="Entrance correct" onPress={() => onVerdict('ENTRANCE_CORRECT')} disabled={disabled} testID={`open-${c.id}-ENTRANCE_CORRECT`} />
        <Button label="Entrance wrong" kind="danger" onPress={() => onVerdict('ENTRANCE_WRONG')} disabled={disabled} testID={`open-${c.id}-ENTRANCE_WRONG`} />
      </View>
      <View style={styles.row}>
        <Button label="Photo outdated" kind="secondary" onPress={() => onVerdict('PHOTO_OUTDATED')} disabled={disabled} testID={`open-${c.id}-PHOTO_OUTDATED`} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.sm },
  row: { flexDirection: 'row', gap: space.sm },
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  card: { gap: space.sm, paddingVertical: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.muted },
  photo: { width: '100%', aspectRatio: 4 / 3, borderRadius: 8, backgroundColor: colors.bg },
  h3: { color: colors.text, fontSize: 17, fontWeight: '700' },
  label: { color: colors.text, fontSize: 15, fontWeight: '600' },
  text: { color: colors.text, fontSize: 16 },
  strong: { color: colors.text, fontSize: 16, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 15 },
  error: { color: colors.danger, fontSize: 15 },
  outcome: { fontSize: 16, fontWeight: '600' },
  input: { minHeight: 48, borderRadius: 10, borderWidth: 1, borderColor: colors.muted, color: colors.text, paddingHorizontal: space.md, fontSize: 16 },
});
