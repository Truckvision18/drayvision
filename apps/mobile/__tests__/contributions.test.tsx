import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Image } from 'react-native';
import { launchCamera } from 'react-native-image-picker';
import type { DriverPhoto } from '@drayvision/shared';
import App from '../src/App';
import { fakeApi, memoryStore } from './fakeApi';
import { destinationPreview, profile } from './fixtures';
import { fakeGps } from './harness';

/** Phase 10 acceptance (app side): driver contributions, parked only. */

const settled = (fn: () => unknown) =>
  act(async () => {
    await fn();
  });

const camera = jest.mocked(launchCamera);

async function bootParked() {
  const gps = fakeGps(true);
  const server = fakeApi([profile()]);
  render(<App locationSource={gps.source} api={server.api} store={memoryStore({ 'drayvision.tolls.consent.v1': 'declined' })} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  await gps.park(0, 0);
  fireEvent.press(screen.getByTestId('tab-kbyg'));
  await waitFor(() => screen.getByTestId('screen-KnowBeforeYouGo'));
  return { gps, server };
}

async function preview(query: string, facilityId: string) {
  fireEvent.changeText(screen.getByTestId('destination-input'), query);
  await settled(() => fireEvent.press(screen.getByTestId('destination-search-button')));
  await settled(() => fireEvent.press(screen.getByTestId(`destination-match-${facilityId}`)));
  await settled(() => fireEvent.press(screen.getByTestId('preview-destination')));
  await waitFor(() => screen.getByTestId('kbyg-change-destination'));
}

async function openPanel(mode?: 'photo' | 'note' | 'condition' | 'confirm') {
  await settled(() => fireEvent.press(screen.getByTestId('kbyg-add-what-you-know')));
  await waitFor(() => screen.getByTestId('add-what-you-know'));
  if (mode) await settled(() => fireEvent.press(screen.getByTestId(`contrib-${mode}`)));
}

const press = (id: string) => settled(() => fireEvent.press(screen.getByTestId(id)));

beforeEach(() => camera.mockClear());

describe('Phase 10 — contributions are parked only', () => {
  it('nothing mounts or loads while moving; the shared lock notice says when it comes back', async () => {
    const { gps, server } = await bootParked();
    await preview('harbor logistics', 'fac-3');
    await openPanel();
    expect(server.api.contributorStatus).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 4; i++) await gps.push(0, 0, 12); // the truck moves
    await waitFor(() => screen.getByTestId('locked-uploads'));
    expect(screen.queryByTestId('add-what-you-know')).toBeNull();
    expect(screen.getByTestId('locked-uploads')).toHaveTextContent('Reports and photos can be sent when you’re parked.');
    // Parking re-opens the gate, so this panel and the route's camera list mount and fetch again. The fakes
    // reply at once, which lands just after gps.park's sync act(): park inside an async act so it settles there.
    await settled(() => gps.park(0, 0));
    await waitFor(() => screen.getByTestId('add-what-you-know'));
  });
});

describe('Phase 10 — photos', () => {
  it('a prohibited location is refused BEFORE the camera opens, and nothing is sent', async () => {
    const { server } = await bootParked();
    server.contrib.setPolicy({
      allowed: false,
      zone: { id: 'zone-test-base', name: 'Fixture Naval Station', reason: 'Military installation: photography is prohibited by federal law.', source: 'Test fixture' },
      message: 'Photos aren’t allowed here: Fixture Naval Station. Military installation: photography is prohibited by federal law.',
    });
    await preview('harbor logistics', 'fac-3');
    await openPanel('photo');
    expect(screen.getByTestId('photo-reminder')).toHaveTextContent('Take photos from public roads while parked.', { exact: false });
    await press('photo-label-STAGING_AREA');
    await press('photo-take');
    expect(server.contrib.photoPolicy).toHaveBeenCalledWith('fac-3', { lng: 0, lat: 0 });
    expect(screen.getByTestId('photo-refused')).toHaveTextContent('Photos aren’t allowed here: Fixture Naval Station.', { exact: false });
    expect(camera).not.toHaveBeenCalled();
    expect(server.contrib.submitPhoto).not.toHaveBeenCalled();
  });

  it('an entrance photo: labels → pin on the map → street → camera → sent with the parked state, device time and place', async () => {
    const { server } = await bootParked();
    await preview('harbor logistics', 'fac-3');
    const previewsBefore = server.facilityPreview.mock.calls.length;
    await openPanel('photo');
    await press('photo-label-TRUCK_ENTRANCE');
    expect(screen.getByTestId('photo-missing')).toHaveTextContent('Tap the map where trucks enter.');
    expect(screen.getByTestId('photo-take')).toBeDisabled();
    await settled(() => fireEvent(screen.getByTestId('pin-picker-map'), 'press', { nativeEvent: { lngLat: [-74.1605, 40.6903] } }));
    expect(screen.getByTestId('entrance-pin')).toBeTruthy();
    expect(screen.getByTestId('photo-missing')).toHaveTextContent('Enter the street the entrance is on.');
    fireEvent.changeText(screen.getByTestId('entrance-street'), 'Dock Rd');
    await press('photo-label-SECURITY_GATE');
    await press('photo-take');

    // The camera is the system camera: a fresh capture, not saved to the camera roll.
    expect(camera).toHaveBeenCalledWith(expect.objectContaining({ mediaType: 'photo', includeBase64: true, saveToPhotos: false }));
    expect(server.contrib.submitPhoto).toHaveBeenCalledTimes(1);
    const sent = server.contrib.submitPhoto.mock.calls[0]![0];
    expect(sent).toMatchObject({
      facility_id: 'fac-3',
      labels: ['TRUCK_ENTRANCE', 'SECURITY_GATE'],
      pin: { lng: -74.1605, lat: 40.6903 },
      entrance_street: 'Dock Rd',
      entrance_id: null,
      taken_at: { lng: 0, lat: 0 },
      vehicle_state: 'PARKED',
    });
    expect(Date.parse(sent.captured_at!)).not.toBeNaN();
    expect(sent.image_base64.length).toBeGreaterThan(16);
    expect(screen.getByTestId('contrib-outcome')).toHaveTextContent('Thanks — a moderator will review it. Faces and plates are blurred before anyone else sees it.');
    // The preview reloads so the screen reflects what changed.
    await waitFor(() => expect(server.facilityPreview.mock.calls.length).toBe(previewsBefore + 1));
  });

  it('an ESTABLISHED driver’s entrance pin opens for other drivers’ confirmations', async () => {
    const { server } = await bootParked();
    server.contrib.setContributor('ESTABLISHED');
    await preview('harbor logistics', 'fac-3');
    await openPanel('photo');
    await press('photo-label-TRUCK_ENTRANCE');
    await settled(() => fireEvent(screen.getByTestId('pin-picker-map'), 'press', { nativeEvent: { lngLat: [-74.1605, 40.6903] } }));
    fireEvent.changeText(screen.getByTestId('entrance-street'), 'Dock Rd');
    await press('photo-take');
    expect(screen.getByTestId('contrib-outcome')).toHaveTextContent('Thanks — other drivers can now confirm this entrance.', { exact: false });
  });

  it('“entrance moved / closed” says which entrance; a cancelled or refused camera sends nothing', async () => {
    const { server } = await bootParked();
    await preview('1 Fixture Way', 'fac-1');
    await openPanel('photo');
    await press('photo-label-ENTRANCE_MOVED_CLOSED');
    expect(within(screen.getByTestId('moved-entrance-g1')).getByText('Corbin St')).toBeTruthy();
    expect(screen.getByTestId('moved-entrance-g1')).toBeChecked(); // the entrance navigation targets now
    camera.mockResolvedValueOnce({ didCancel: true });
    await press('photo-take');
    expect(server.contrib.submitPhoto).not.toHaveBeenCalled();
    camera.mockResolvedValueOnce({ errorCode: 'permission' });
    await press('photo-take');
    expect(server.contrib.submitPhoto).not.toHaveBeenCalled();
    expect(screen.getByTestId('contrib-outcome')).toHaveTextContent('Camera access is off for DrayVision. Turn it on in Settings to add a photo.');
    await press('photo-take');
    expect(server.contrib.submitPhoto.mock.calls[0]![0]).toMatchObject({ labels: ['ENTRANCE_MOVED_CLOSED'], entrance_id: 'g1', pin: null, entrance_street: null });
  });

  it('photos are paused without a face / plate detector (notes and conditions still work)', async () => {
    const { server } = await bootParked();
    server.contrib.setContributor('NEW', { photos_enabled: false });
    await preview('harbor logistics', 'fac-3');
    await openPanel('photo');
    expect(screen.getByTestId('photos-paused')).toHaveTextContent('Photo uploads are paused: automatic face and licence-plate blurring isn’t set up yet.', { exact: false });
    expect(screen.queryByTestId('photo-take')).toBeNull();
    expect(camera).not.toHaveBeenCalled();
  });

  it('closed until the contributor licence is in place', async () => {
    const { server } = await bootParked();
    server.contrib.setContributor('NEW', { contributions_enabled: false });
    await preview('harbor logistics', 'fac-3');
    await settled(() => fireEvent.press(screen.getByTestId('kbyg-add-what-you-know')));
    await waitFor(() => screen.getByTestId('contrib-disabled'));
    expect(screen.queryByTestId('contrib-photo')).toBeNull();
  });
});

describe('Phase 10 — notes and conditions', () => {
  it('a note sends only the fields the driver filled in', async () => {
    const { server } = await bootParked();
    await preview('1 Fixture Way', 'fac-1');
    await openPanel('note');
    expect(screen.getByTestId('note-send')).toBeDisabled();
    fireEvent.changeText(screen.getByTestId('note-check-in'), 'Window 2, show the booking number');
    await press('note-send');
    expect(server.contrib.submitNote).toHaveBeenCalledWith({
      facility_id: 'fac-1',
      hours_observed: null,
      check_in_procedure: 'Window 2, show the booking number',
      staging_wait: null,
      free_text: null,
      observed_at: null,
      vehicle_state: 'PARKED',
    });
    expect(screen.getByTestId('contrib-outcome')).toHaveTextContent('Thanks — a moderator will review it before other drivers see it.');
  });

  it('an unusual wait needs a rough duration; the report is live, marked not yet validated, and expires', async () => {
    const { server } = await bootParked();
    await preview('1 Fixture Way', 'fac-1');
    await openPanel('condition');
    await press('condition-kind-UNUSUAL_WAIT');
    expect(screen.getByTestId('condition-send')).toBeDisabled();
    await press('condition-wait-60');
    await press('condition-send');
    expect(server.contrib.reportCondition).toHaveBeenCalledWith('fac-1', { kind: 'UNUSUAL_WAIT', wait_minutes: 60, note: null, vehicle_state: 'PARKED' });
    expect(screen.getByTestId('contrib-outcome')).toHaveTextContent('Thanks — other drivers see this, marked “not yet validated”, until Nov 9, 2026.');

    await press('contrib-condition');
    await press('condition-kind-ENTRANCE_BLOCKED');
    await press('condition-send');
    expect(server.contrib.reportCondition).toHaveBeenLastCalledWith('fac-1', { kind: 'ENTRANCE_BLOCKED', wait_minutes: null, note: null, vehicle_state: 'PARKED' });
  });
});

describe('Phase 10 — confirmations', () => {
  it('a NEW driver is told why they can’t confirm yet', async () => {
    const { server } = await bootParked();
    await preview('1 Fixture Way', 'fac-1');
    await openPanel('confirm');
    expect(screen.getByTestId('confirm-not-established')).toHaveTextContent('You can confirm entrances once a moderator has approved one of your contributions.');
    expect(server.api.openForValidation).not.toHaveBeenCalled();
  });

  it('an ESTABLISHED driver confirms another driver’s pin (blurred photo from our API, no contributor identity) and disputes the entrance', async () => {
    const { server } = await bootParked();
    server.contrib.setContributor('ESTABLISHED');
    server.contrib.setOpen({
      contributions: [
        {
          id: 'c-9',
          facility_id: 'fac-1',
          kind: 'PHOTO',
          status: 'OPEN_FOR_VALIDATION',
          labels: ['TRUCK_ENTRANCE'],
          image_path: '/contributions/c-9/photo',
          pin: { lng: -74.151, lat: 40.681 },
          entrance_street: 'Port St',
          captured_at: '2026-11-02T13:15:00.000Z',
          last_confirmed_at: null,
          confirmations: 1,
        },
      ],
      message: null,
    });
    await preview('1 Fixture Way', 'fac-1');
    await openPanel('confirm');
    await waitFor(() => screen.getByTestId('open-c-9'));
    const img = within(screen.getByTestId('open-c-9')).UNSAFE_getByType(Image);
    expect(img.props.source).toEqual({ uri: 'http://api.test/contributions/c-9/photo', headers: { 'x-device-id': 'dev-x' } });
    expect(screen.getByTestId('open-c-9')).toHaveTextContent('Truck entrance · Port St', { exact: false });
    expect(screen.getByTestId('open-c-9')).toHaveTextContent('Taken Nov 2, 2026 · 1 confirmation so far', { exact: false });
    await press('open-c-9-ENTRANCE_CORRECT');
    expect(server.contrib.validateContribution).toHaveBeenCalledWith('c-9', { verdict: 'ENTRANCE_CORRECT', note: null, vehicle_state: 'PARKED' });
    expect(screen.getByTestId('contrib-outcome')).toHaveTextContent('Thanks — your confirmation is counted.');

    await press('contrib-confirm');
    await press('confirm-entrance-wrong');
    expect(server.contrib.validateEntrance).toHaveBeenCalledWith('fac-1', 'g1', { verdict: 'ENTRANCE_WRONG', note: null, vehicle_state: 'PARKED' });
    expect(screen.getByTestId('contrib-outcome')).toHaveTextContent('Until they do, navigation won’t send trucks to that entrance.', { exact: false });
  });
});

describe('Phase 10 — what other drivers see, and the contributor’s own record', () => {
  const photo = (over: Partial<DriverPhoto> = {}): DriverPhoto => ({
    id: 'c-1',
    image_path: '/contributions/c-1/photo',
    labels: ['TRUCK_ENTRANCE', 'SECURITY_GATE'],
    captured_at: '2026-11-02T13:15:00.000Z',
    captured_at_source: 'EXIF',
    last_confirmed_at: '2026-11-20T09:00:00.000Z',
    verified_via: 'DRIVER_CONFIRMATIONS',
    status: 'VERIFIED',
    dispute: null,
    pin: { lng: -74.15, lat: 40.68 },
    attribution: 'Photo by a DrayVision driver',
    ...over,
  });

  it('Know Before You Go shows verified photos with capture and last-confirmed dates, and the entrance dispute banner', async () => {
    const { gps, server } = await bootParked();
    server.setPreview(
      destinationPreview({
        driver_photos: {
          status: 'OK',
          photos: [photo(), photo({ id: 'c-2', image_path: '/contributions/c-2/photo', labels: ['STAGING_AREA'], last_confirmed_at: null, verified_via: 'MODERATOR', status: 'DISPUTED', dispute: 'A driver says this photo is outdated. A reviewer is checking.' })],
          message: null,
        },
        entrance_disputes: [
          {
            entrance_id: 'g1',
            street: 'Corbin St',
            reason: 'REPORTED_MOVED_OR_CLOSED',
            reported_at: '2026-11-06T11:00:00.000Z',
            message: 'A driver reported the truck entrance on Corbin St has moved or closed. A reviewer is checking; it isn’t used for navigation until then.',
          },
        ],
      }),
    );
    await preview('1 Fixture Way', 'fac-1');
    expect(screen.getByTestId('entrance-dispute-g1')).toHaveTextContent('has moved or closed. A reviewer is checking; it isn’t used for navigation until then.', { exact: false });
    expect(screen.getByTestId('driver-photo-dates-c-1')).toHaveTextContent('Taken Nov 2, 2026 · Last confirmed Nov 20, 2026');
    expect(screen.getByTestId('driver-photo-c-1')).toHaveTextContent('Confirmed by other drivers · Photo by a DrayVision driver', { exact: false });
    expect(screen.getByTestId('driver-photo-dates-c-2')).toHaveTextContent('Not re-confirmed yet', { exact: false });
    expect(screen.getByTestId('driver-photo-disputed-c-2')).toHaveTextContent('A reviewer is checking.', { exact: false });
    const img = within(screen.getByTestId('driver-photo-c-1')).UNSAFE_getByType(Image);
    expect(img.props.source.uri).toBe('http://api.test/contributions/c-1/photo');
    expect(server.contrib.contributionPhotoSource).toHaveBeenCalledWith('/contributions/c-1/photo');

    // Photos are previews: they lock while the truck moves.
    for (let i = 0; i < 4; i++) await gps.push(0, 0, 12);
    await waitFor(() => expect(screen.queryByTestId('driver-photo-c-1')).toBeNull());
  });

  it('My contributions (Reports tab) shows each status and the moderator’s reason', async () => {
    const { server } = await bootParked();
    const rejected = server.contrib.seed({ kind: 'NOTE', status: 'REJECTED', facility_id: 'fac-1', note: { hours_observed: null, check_in_procedure: null, staging_wait: null, free_text: 'Gate 9 closes at noon' }, feedback: 'Not approved: Gate 9 hours are posted differently' });
    const live = server.contrib.seed({ kind: 'CONDITION', status: 'LIVE', facility_id: 'fac-1', condition: { kind: 'CONSTRUCTION', wait_minutes: null, note: null, expires_at: '2026-11-09T12:00:00.000Z' } });
    await settled(() => fireEvent.press(screen.getByTestId('tab-reports')));
    await waitFor(() => screen.getByTestId(`my-contribution-${rejected.id}`));
    expect(screen.getByTestId(`my-contribution-${rejected.id}`)).toHaveTextContent('Note · Not approved', { exact: false });
    expect(screen.getByTestId(`my-contribution-feedback-${rejected.id}`)).toHaveTextContent('Not approved: Gate 9 hours are posted differently');
    expect(screen.getByTestId(`my-contribution-${live.id}`)).toHaveTextContent('Condition · Construction · Live for other drivers', { exact: false });
  });
});
