import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Image, Linking, StyleSheet } from 'react-native';
import App from '../src/App';
import { fakeApi, memoryStore } from './fakeApi';
import { ADDRESS_POINT, destinationPreview, ENTRANCE, profile, streetImage, unverifiedFacility } from './fixtures';
import { fakeGps } from './harness';

/** Phase 9 acceptance (app side): Destination Preview & Know Before You Go. */

const settled = (fn: () => unknown) =>
  act(async () => {
    await fn();
  });

/** iPhone SE / mini logical width: the narrowest phone we design for. */
const PHONE_WIDTH = 375;

async function bootParked(opts: { tolls?: boolean } = {}) {
  const gps = fakeGps(true);
  const server = fakeApi([profile()]);
  const store = memoryStore(opts.tolls === false ? {} : { 'drayvision.tolls.consent.v1': 'granted' });
  render(<App locationSource={gps.source} api={server.api} store={store} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  await gps.park(0, 0);
  fireEvent.press(screen.getByTestId('tab-kbyg'));
  await waitFor(() => screen.getByTestId('screen-KnowBeforeYouGo'));
  return { gps, server };
}

/** Steps 1–3: type the delivery address, pick the facility, tap Preview Destination. */
async function previewByAddress(address: string, facilityId: string) {
  fireEvent.changeText(screen.getByTestId('destination-input'), address);
  await settled(() => fireEvent.press(screen.getByTestId('destination-search-button')));
  await settled(() => fireEvent.press(screen.getByTestId(`destination-match-${facilityId}`)));
  await settled(() => fireEvent.press(screen.getByTestId('preview-destination')));
  await waitFor(() => screen.getByTestId('kbyg-change-destination'));
}

/** Every node of the rendered tree, for layout checks. */
interface JsonNode {
  props: Record<string, unknown>;
  children: Array<JsonNode | string> | null;
}
function nodes(t: unknown): JsonNode[] {
  if (!t || typeof t !== 'object') return [];
  if (Array.isArray(t)) return t.flatMap(nodes);
  const n = t as JsonNode;
  return [n, ...(n.children ?? []).flatMap((c: JsonNode | string) => (typeof c === 'string' ? [] : nodes(c)))];
}

describe('Phase 9 — address → facility → preview → navigation target', () => {
  it('navigation targets the VERIFIED ENTRANCE coordinates, not the street-address point', async () => {
    const { server } = await bootParked();
    await previewByAddress('1 Fixture Way', 'fac-1');
    expect(server.facilityPreview).toHaveBeenCalledWith('fac-1', { moveId: null });
    expect(screen.getByTestId('entrance-target-VERIFIED_ENTRANCE')).toBeTruthy();
    expect(screen.getByTestId('entrance-target-message')).toHaveTextContent('Navigation targets the verified truck entrance on Corbin St, not the street address.');

    // The trip is planned to the entrance; Start Navigation is the single action.
    await waitFor(() => expect(server.route).toHaveBeenCalled());
    const req = server.route.mock.calls[0]![0];
    expect(req.destination_coords).toEqual(ENTRANCE);
    expect(req.destination_coords).not.toEqual(ADDRESS_POINT);
    const start = await screen.findByTestId('kbyg-start');
    await waitFor(() => expect(start).not.toBeDisabled());
    await settled(() => fireEvent.press(start));
    await waitFor(() => screen.getByTestId('maneuver-banner'));
  });

  it('a facility without a verified entrance shows the plain "not yet verified" state and navigates to the address', async () => {
    const { server } = await bootParked();
    fireEvent.changeText(screen.getByTestId('destination-input'), 'harbor logistics');
    await settled(() => fireEvent.press(screen.getByTestId('destination-search-button')));
    expect(within(screen.getByTestId('destination-match-fac-3')).getByText('Truck entrance not yet verified')).toBeTruthy();
    await settled(() => fireEvent.press(screen.getByTestId('preview-destination'))); // single match is preselected
    await waitFor(() => screen.getByTestId('entrance-target-ADDRESS_POINT'));
    expect(screen.getByTestId('entrance-target-message')).toHaveTextContent('Truck entrance not yet verified — navigating to address');
    expect(screen.getByTestId('entrance-contribute-hint')).toBeTruthy(); // the Phase 10 contribution offer, after arrival
    await waitFor(() => expect(server.route).toHaveBeenCalled());
    expect(server.route.mock.calls[0]![0].destination_coords).toEqual(unverifiedFacility.address_location);
    // ...and no guessed conditions either.
    expect(screen.getByTestId('conditions-no-data')).toHaveTextContent('No data — we won’t guess.');
  });

  it('says plainly when the address is not in the directory (no guess)', async () => {
    const { server } = await bootParked();
    fireEvent.changeText(screen.getByTestId('destination-input'), '999 Nowhere Rd');
    await settled(() => fireEvent.press(screen.getByTestId('destination-search-button')));
    expect(screen.getByTestId('destination-no-match')).toHaveTextContent(/No facility in the DrayVision directory/);
    expect(screen.queryByTestId('preview-destination')).toBeNull();
    expect(server.facilityPreview).not.toHaveBeenCalled();
  });
});

describe('Phase 9 — street-level imagery: attribution + capture date, every image', () => {
  it('renders the Mapillary image from OUR API with "© Mapillary", the creator, CC BY-SA and its capture date', async () => {
    const { server } = await bootParked();
    await previewByAddress('1 Fixture Way', 'fac-1');
    const card = screen.getByTestId('street-image-mly-1');
    const img = within(card).UNSAFE_getByType(Image);
    expect(img.props.source).toEqual({ uri: 'http://api.test/imagery/street/mapillary/mly-1?heading=93', headers: { 'x-device-id': 'dev-x' } });
    expect(server.previewImageSource).toHaveBeenCalledWith('/imagery/street/mapillary/mly-1?heading=93');
    expect(screen.getByTestId('street-image-captured-mly-1')).toHaveTextContent('Captured May 2, 2026');
    const attribution = screen.getByTestId('street-image-attribution-mly-1');
    expect(attribution).toHaveTextContent('© Mapillary · photo by portdriver · CC BY-SA');
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    fireEvent.press(attribution);
    expect(open).toHaveBeenCalledWith('https://www.mapillary.com');
    open.mockRestore();
  });

  it('labels an old, distant image with its capture date — never as current', async () => {
    const { server } = await bootParked();
    server.setPreview(
      destinationPreview({
        street_level: { status: 'OK', provider: 'mapillary', fallback_used: false, message: null, images: [streetImage({ id: 'old', captured_at: '2020-03-14T10:00:00.000Z', age: 'OLD', proximity: 'DISTANT', distance_m: 42 })] },
      }),
    );
    await previewByAddress('1 Fixture Way', 'fac-1');
    expect(screen.getByTestId('street-image-captured-old')).toHaveTextContent('Captured Mar 14, 2020');
    const caveats = screen.getAllByTestId('street-image-caveat-old').map((n) => n.props.children);
    expect(caveats).toEqual(['Older image — the site may have changed', 'Taken 42 m from the entrance']);
  });

  it('a Google Street View fallback image opens on its OWN screen with no map, "Google Maps" attribution, never cached', async () => {
    const { server } = await bootParked();
    const g = streetImage({
      id: 'pano-abc',
      provider: 'google',
      image_path: '/imagery/street/google/pano-abc?heading=180',
      captured_at: '2019-07-01T00:00:00.000Z',
      captured_precision: 'MONTH',
      age: 'OLD',
      display: 'OWN_SCREEN_ONLY',
      attribution: { text: 'Google Maps', link_url: null, creator: null, license: null, license_url: null },
    });
    server.setPreview(destinationPreview({ street_level: { status: 'OK', provider: 'google', fallback_used: true, message: null, images: [g] } }));
    await previewByAddress('1 Fixture Way', 'fac-1');
    // Not on the KBYG screen, which also shows our (non-Google) aerial map.
    expect(within(screen.getByTestId('street-image-pano-abc')).UNSAFE_queryAllByType(Image)).toHaveLength(0);
    expect(server.previewImageSource).not.toHaveBeenCalledWith(g.image_path, expect.anything());
    await settled(() => fireEvent.press(screen.getByTestId('street-image-open-pano-abc')));
    const own = screen.getByTestId('own-screen-pano-abc');
    expect(within(own).queryByTestId('aerial-map')).toBeNull();
    expect(within(own).queryByTestId('map-view')).toBeNull();
    expect(within(own).UNSAFE_getByType(Image).props.source).toMatchObject({ uri: 'http://api.test/imagery/street/google/pano-abc?heading=180', cache: 'reload' });
    expect(within(own).getByTestId('street-image-captured-pano-abc')).toHaveTextContent('Captured Jul 2019');
    expect(within(own).getByTestId('street-image-attribution-pano-abc')).toHaveTextContent('Google Maps');
  });

  it('imagery is parked-only: while the phone is moving the previews are locked and no image is requested', async () => {
    const gps = fakeGps(true);
    const server = fakeApi([profile()]);
    render(<App locationSource={gps.source} api={server.api} store={memoryStore()} />);
    await waitFor(() => screen.getByTestId('plan-screen'));
    await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
    fireEvent.press(screen.getByTestId('tab-kbyg'));
    for (let i = 0; i < 4; i++) await gps.push(0, 0, 12); // moving, no navigation session
    await previewByAddress('1 Fixture Way', 'fac-1');
    expect(screen.getAllByTestId('locked-previews').length).toBeGreaterThanOrEqual(2); // street level + aerial
    expect(screen.queryByTestId('street-image-mly-1')).toBeNull();
    expect(screen.queryByTestId('aerial-map')).toBeNull();
    expect(server.previewImageSource).not.toHaveBeenCalled();
  });
});

describe('Phase 9 — Know Before You Go: one screen, five sections, one action', () => {
  it('renders all five sections with data from the phase APIs, at phone width, with no horizontal scrolling', async () => {
    const { server } = await bootParked();
    await previewByAddress('1 Fixture Way', 'fac-1');
    await waitFor(() => expect(screen.getByTestId('kbyg-start')).not.toBeDisabled());

    // 1. Verified entrance + preview (street level, aerial, driver photos, facility notes).
    const s1 = screen.getByTestId('kbyg-entrance');
    expect(within(s1).getByTestId('entrance-target-VERIFIED_ENTRANCE')).toBeTruthy();
    expect(within(s1).getByTestId('street-image-mly-1')).toBeTruthy();
    expect(within(s1).getByTestId('aerial-map').props.mapStyle).toBe('http://api.test/tiles/maptiler/proxy/maps/hybrid-v4/style.json');
    expect(within(s1).getByTestId('aerial-attribution')).toHaveTextContent('© MapTiler © OpenStreetMap contributors');
    expect(within(s1).getByTestId('driver-photos')).toHaveTextContent('No verified driver photos yet.');
    expect(within(s1).getByTestId('facility-notes')).toHaveTextContent(/Receiving office: Gate house, window 3/);
    expect(within(s1).getByTestId('facility-notes')).toHaveTextContent(/Parking: No overnight parking/);
    // 2. Phase 5 safety result of the chosen route.
    expect(within(screen.getByTestId('kbyg-safety')).getByTestId('kbyg-safety-PASS')).toBeTruthy();
    // 3. Phase 6 toll estimate with its computed-at time.
    expect(within(screen.getByTestId('kbyg-tolls')).getByText(/estimate, as of/)).toBeTruthy();
    // 4. Reported conditions with age + validation state.
    expect(within(screen.getByTestId('kbyg-conditions')).getByTestId('condition-WAIT')).toHaveTextContent(/About 35 min wait.*20 min ago · Not yet validated · Driver report/);
    // 5. Phase 8 cameras near the destination (corridor fetched for the chosen route).
    expect(within(screen.getByTestId('kbyg-cameras')).getByTestId('route-cameras')).toBeTruthy();
    expect(server.cameraCorridor).toHaveBeenCalled();
    // One action.
    expect(screen.getAllByText('Start Navigation')).toHaveLength(1);

    // Phone width: nothing scrolls sideways and nothing is wider than the phone.
    const all = nodes(screen.toJSON());
    expect(all.filter((n) => n.props.horizontal === true)).toEqual([]);
    for (const n of all) {
      const st = (StyleSheet.flatten(n.props.style as never) ?? {}) as Record<string, unknown>;
      for (const k of ['width', 'minWidth'] as const) {
        const v = st[k];
        if (typeof v === 'number') expect(v).toBeLessThanOrEqual(PHONE_WIDTH);
      }
    }
    for (const img of screen.UNSAFE_getAllByType(Image)) expect(StyleSheet.flatten(img.props.style).width).toBe('100%');
  });

  it('is not reachable while driving: once the trip starts and the truck moves, only navigation is shown', async () => {
    const { gps } = await bootParked();
    await previewByAddress('1 Fixture Way', 'fac-1');
    await waitFor(() => expect(screen.getByTestId('kbyg-start')).not.toBeDisabled());
    await settled(() => fireEvent.press(screen.getByTestId('kbyg-start')));
    for (let i = 0; i < 4; i++) await gps.push(0, 0.0001 * i, 12);
    expect(screen.queryByTestId('screen-KnowBeforeYouGo')).toBeNull();
    expect(screen.queryByTestId('tab-kbyg')).toBeNull();
  });
});
