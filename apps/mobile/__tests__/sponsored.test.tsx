import React from 'react';
import { Dimensions, Linking, StyleSheet } from 'react-native';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { DirectoryResponse } from '@drayvision/shared';
import App from '../src/App';
import { LAYER_SPECS } from '../src/map/overlays';
import { COMPACT_WIDTH } from '../src/sponsored/SponsoredCard';
import { SPONSORED_BADGE_MIN_FONT } from '../src/sponsored/SponsoredBadge';
import { colors } from '../src/theme';
import { fakeApi, memoryStore } from './fakeApi';
import { profile } from './fixtures';
import { fakeGps, inSheet } from './harness';

/**
 * Phase 12 (app side): sponsored pins on the planning map, the stops & services directory, the
 * advertiser detail page, and "Breakdown help". The server owns the context rule, ranking and
 * the metrics (services/api/test/sponsored.test.ts); here we prove the app asks in the driver's
 * real context, keeps every sponsored surface labelled at phone size, and only shows any of it
 * from a parked truck on a planning surface.
 */

const BBOX: [number, number, number, number] = [-74.2, 40.6, -74.0, 40.8];

const settled = (fn: () => unknown) =>
  act(async () => {
    await fn();
  });

async function bootApp({ parked = true } = {}) {
  const gps = fakeGps(true);
  const server = fakeApi([profile()]);
  render(<App locationSource={gps.source} api={server.api} store={memoryStore({ 'drayvision.tolls.consent.v1': 'granted' })} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  if (parked) await gps.park(0, 0);
  else await gps.push(0, 0, 12);
  return { gps, server };
}

/** Plan a move to the port terminal (Preview Destination), then back on the planning map. */
async function planPortMove() {
  fireEvent.press(screen.getByTestId('tab-kbyg'));
  fireEvent.changeText(screen.getByTestId('destination-input'), '1 Fixture Way');
  await settled(() => fireEvent.press(screen.getByTestId('destination-search-button')));
  await settled(() => fireEvent.press(screen.getByTestId('destination-match-fac-1')));
  await settled(() => fireEvent.press(screen.getByTestId('preview-destination')));
  await waitFor(() => screen.getByTestId('kbyg-change-destination'));
  fireEvent.press(screen.getByTestId('tab-plan'));
  fireEvent(screen.getByTestId('map-view'), 'regionDidChange', { nativeEvent: { bounds: BBOX } });
}

type PinFeature = { properties: { id: string; label: string; name: string } };
const pins = (): PinFeature[] => screen.getByTestId('source-sponsored').props.data.features;
const visibility = (layerId: string): string => screen.getByTestId(`layer-${layerId}`).props.layout.visibility;
const tapPin = (id: string) => settled(() => fireEvent(screen.getByTestId('source-sponsored'), 'press', { nativeEvent: { features: [{ properties: { id } }] } }));

/** The last directory response the (fake) server sent. */
async function lastSearch(server: ReturnType<typeof fakeApi>): Promise<DirectoryResponse> {
  const results = server.sponsored.search.mock.results;
  return (await results[results.length - 1]!.value) as DirectoryResponse;
}

/** Results on screen, in screen order: `o:<id>` organic, `s:<id>` sponsored. */
const shownResults = (): string[] =>
  screen.queryAllByTestId(/^(directory-organic|sponsored-item)-/).map((el) => {
    const id = el.props.testID as string;
    return id.startsWith('sponsored-item-') ? `s:${id.slice('sponsored-item-'.length)}` : `o:${id.slice('directory-organic-'.length)}`;
  });

type Element = ReturnType<typeof screen.getByTestId>;

/** THE label check: exact text, never shrunk, truncated or hidden, readable size. */
function expectLabel(badge: Element) {
  expect(badge).toHaveTextContent('Sponsored');
  const box = (StyleSheet.flatten(badge.props.style) ?? {}) as Record<string, unknown>;
  expect(box.flexShrink).toBe(0);
  expect(box.display).not.toBe('none');
  expect((box.opacity as number | undefined) ?? 1).toBeGreaterThan(0);
  const text = within(badge).getByText('Sponsored');
  expect(text.props.numberOfLines).toBeUndefined();
  expect(StyleSheet.flatten(text.props.style).fontSize).toBeGreaterThanOrEqual(SPONSORED_BADGE_MIN_FONT);
}

/** On a phone the label gets its own line, so a long business name can never squeeze it out. */
function expectHead(testID: string, width: number) {
  const dir = StyleSheet.flatten(screen.getByTestId(testID).props.style).flexDirection;
  expect(dir).toBe(width < COMPACT_WIDTH ? 'column' : 'row');
}

const PHONES: Array<[string, number, number]> = [
  ['320×568 (smallest supported phone)', 320, 568],
  ['360×800 (common Android)', 360, 800],
  ['375×667 (iPhone SE)', 375, 667],
  ['390×844 (iPhone 14)', 390, 844],
  ['412×915 (large Android)', 412, 915],
  ['430×932 (iPhone Pro Max)', 430, 932],
];

describe.each(PHONES)('Phase 12 acceptance — every sponsored surface carries the label at phone size %s', (_name, width, height) => {
  beforeEach(() => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  });
  afterEach(() => {
    (Dimensions.get as jest.Mock).mockRestore();
  });

  it('sponsored map pins (planning view) and the pin detail page', async () => {
    const { server } = await bootApp();
    await planPortMove();
    await waitFor(() => expect(server.sponsored.pins).toHaveBeenCalledWith('PORT_MOVE', BBOX), { timeout: 3000 });
    await waitFor(() => expect(pins().length).toBeGreaterThan(0));
    // Every pin carries the label in its data, and the pin's map label leads with it.
    for (const f of pins()) expect(f.properties.label).toBe('Sponsored');
    const labelLayer = LAYER_SPECS.sponsored.find((l) => l.id === 'dv-sponsored-label')!;
    expect(labelLayer.layout!['text-field']).toEqual(['concat', ['get', 'label'], ' · ', ['get', 'name']]);
    expect(['dv-sponsored-pin', 'dv-sponsored-label'].map(visibility)).toEqual(['visible', 'visible']);
    // Visually distinct from organic pins: no other layer uses the sponsored colour.
    const others = JSON.stringify(Object.entries(LAYER_SPECS).filter(([g]) => g !== 'sponsored'));
    expect(others).not.toContain(colors.sponsored);

    // Tap → the labelled detail page, over the map.
    await tapPin('sp-yard');
    await waitFor(() => screen.getByTestId('sponsored-detail-label'));
    expect(within(screen.getByTestId('plan-sponsored-overlay')).getByTestId('sponsored-detail-label')).toBeTruthy();
    expectLabel(screen.getByTestId('sponsored-detail-label'));
    expectHead('sponsored-detail-head', width);
    expect(screen.getByTestId('sponsored-detail-why')).toHaveTextContent(/^Sponsored · Container yard — shown because/);
    expect(screen.getByTestId('sponsored-disclosure')).toHaveTextContent(/^Paid placement\. It doesn’t change your route, safety checks or wait estimates\./);
    expect(server.sponsored.listing).toHaveBeenCalledWith('sp-yard', 'PORT_MOVE');
  });

  it('directory results (every kind) and the detail page opened from them', async () => {
    const { server } = await bootApp();
    await settled(() => fireEvent.press(screen.getByTestId('tab-stops')));
    let seen = 0;
    for (const kind of ['FUEL', 'PARKING', 'REPAIR', 'TIRE', 'YARD'] as const) {
      const calls = server.sponsored.search.mock.calls.length;
      await settled(() => fireEvent.press(screen.getByTestId(`stops-kind-${kind}`)));
      await waitFor(() => expect(server.sponsored.search.mock.calls.length).toBeGreaterThan(kind === 'FUEL' ? 0 : calls));
      const res = await lastSearch(server);
      await waitFor(() => expect(shownResults()).toHaveLength(res.results.length));
      const ads = res.results.filter((r) => r.type === 'SPONSORED');
      expect(screen.queryAllByTestId(/^sponsored-item-/)).toHaveLength(ads.length);
      for (const a of ads) {
        expect(a.type === 'SPONSORED' && a.listing.label).toBe('Sponsored');
        const id = a.type === 'SPONSORED' ? a.listing.id : '';
        expectLabel(screen.getByTestId(`sponsored-label-${id}`));
        expectHead(`sponsored-head-${id}`, width);
        expect(within(screen.getByTestId(`sponsored-item-${id}`)).getByText(/^Sponsored · .+ — shown because/)).toBeTruthy();
      }
      seen += ads.length;
    }
    expect(seen).toBeGreaterThanOrEqual(3); // the fixtures put ads in front of the label check

    // And the detail page opened from the directory.
    await settled(() => fireEvent.press(screen.getByTestId('stops-kind-FUEL')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-fuel'));
    await settled(() => fireEvent.press(screen.getByTestId('sponsored-item-sp-fuel')));
    await waitFor(() => screen.getByTestId('sponsored-detail-label'));
    expectLabel(screen.getByTestId('sponsored-detail-label'));
    expectHead('sponsored-detail-head', width);
  });
});

describe('Phase 12 — the app asks only in the driver’s real context', () => {
  it('a port move shows container-yard pins, never the truck stop; a fuel search shows the truck stop, never the yard', async () => {
    const { server } = await bootApp();
    await planPortMove();
    await waitFor(() => expect(pins().map((p) => p.properties.id)).toEqual(['sp-yard']), { timeout: 3000 });
    expect(server.sponsored.pins.mock.calls.every(([context]) => context === 'PORT_MOVE')).toBe(true);

    await settled(() => fireEvent.press(screen.getByTestId('tab-stops')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-fuel'));
    expect(server.sponsored.search).toHaveBeenLastCalledWith({ kind: 'FUEL', near: { lng: 0, lat: 0 }, q: null, context: null });
    expect((await lastSearch(server)).context).toBe('FUEL_STOP');
    expect(screen.queryByTestId('sponsored-item-sp-yard')).toBeNull();

    await settled(() => fireEvent.press(screen.getByTestId('stops-kind-YARD')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-yard'));
    expect((await lastSearch(server)).context).toBe('PORT_MOVE');
    expect(screen.queryByTestId('sponsored-item-sp-fuel')).toBeNull();
  });

  it('no context, no pins: with nothing being planned the planning map asks for none', async () => {
    const { server } = await bootApp();
    fireEvent(screen.getByTestId('map-view'), 'regionDidChange', { nativeEvent: { bounds: BBOX } });
    await act(async () => {
      await new Promise<void>((r) => setTimeout(() => r(), 800));
    });
    expect(server.api.restrictions).toHaveBeenCalled();
    expect(server.sponsored.pins).not.toHaveBeenCalled();
    expect(pins()).toEqual([]);
  });

  it('planning view only: the facility map and the navigation map never show sponsored pins', async () => {
    const { server } = await bootApp();
    await planPortMove();
    await waitFor(() => expect(pins().length).toBe(1), { timeout: 3000 });
    const calls = server.sponsored.pins.mock.calls.length;

    fireEvent.press(screen.getByTestId('tab-port'));
    fireEvent.press(screen.getByTestId('port-segment-map'));
    // The Ports tab's facility map is in the sheet, over the planning map: check that one.
    const facility = inSheet();
    expect(facility.getByTestId('map-facility')).toBeTruthy();
    fireEvent(facility.getByTestId('map-view'), 'regionDidChange', { nativeEvent: { bounds: BBOX } });
    await act(async () => {
      await new Promise<void>((r) => setTimeout(() => r(), 800));
    });
    expect(facility.getByTestId('layer-dv-sponsored-pin').props.layout.visibility).toBe('none');
    expect(facility.getByTestId('source-sponsored').props.data.features).toEqual([]);
    expect(server.sponsored.pins.mock.calls.length).toBe(calls); // the facility map never asks

    fireEvent.press(screen.getByTestId('tab-plan'));
    await waitFor(() => screen.getByTestId('start-nav'));
    await settled(() => fireEvent.press(screen.getByTestId('start-nav')));
    await waitFor(() => screen.getByTestId('map-navigate'));
    fireEvent(screen.getByTestId('map-view'), 'regionDidChange', { nativeEvent: { bounds: BBOX } });
    await act(async () => {
      await new Promise<void>((r) => setTimeout(() => r(), 800));
    });
    expect(visibility('dv-sponsored-pin')).toBe('none');
    expect(server.sponsored.pins.mock.calls.length).toBe(calls);
  });
});

describe('Phase 12 — parked surfaces only', () => {
  it('the stops directory is locked while the truck is moving, and nothing is searched', async () => {
    const { server, gps } = await bootApp({ parked: false });
    await settled(() => fireEvent.press(screen.getByTestId('tab-stops')));
    expect(screen.getByTestId('locked-directory')).toHaveTextContent('Stops and services can be searched when you’re parked.');
    expect(screen.queryByTestId('stops-directory')).toBeNull();
    expect(server.sponsored.search).not.toHaveBeenCalled();
    await settled(() => gps.park(0, 0));
    await waitFor(() => screen.getByTestId('stops-directory'));
    await waitFor(() => expect(server.sponsored.search).toHaveBeenCalledTimes(1));
  });
});

describe('Phase 12 — the directory: organic and sponsored, in the server’s order', () => {
  it('renders results in the server’s order (the app never re-ranks), marks legal places to stop, and credits the source', async () => {
    const { server } = await bootApp();
    await settled(() => fireEvent.press(screen.getByTestId('tab-stops')));
    await settled(() => fireEvent.press(screen.getByTestId('stops-kind-REPAIR')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-svc'));
    const res = await lastSearch(server);
    expect(shownResults()).toEqual(res.results.map((r) => (r.type === 'SPONSORED' ? `s:${r.listing.id}` : `o:${r.id}`)));
    expect(shownResults()[0]).toBe('o:osm-repair-1'); // the server put organic first here

    await settled(() => fireEvent.press(screen.getByTestId('stops-kind-PARKING')));
    await waitFor(() => screen.getByTestId('directory-organic-osm-park-1'));
    expect(screen.getByTestId('directory-safety-osm-park-1')).toHaveTextContent('Truck parking / rest area — a legal place to stop');
    expect(screen.getByTestId('stops-attribution')).toHaveTextContent('© OpenStreetMap contributors');
    await settled(() => fireEvent.press(screen.getByTestId('directory-organic-osm-park-1')));
    expect(screen.getByTestId('organic-detail')).toBeTruthy();
    expect(inSheet().queryByTestId(/sponsored-label/)).toBeNull(); // organic places are never labelled sponsored
  });

  it('a query is sent as typed, and an ads-only answer says so', async () => {
    const { server } = await bootApp();
    server.sponsored.setOrganic([]);
    await settled(() => fireEvent.press(screen.getByTestId('tab-stops')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-fuel'));
    expect(screen.getByTestId('stops-message')).toHaveTextContent('No places from our directory match here yet — the results shown are sponsored.');
    fireEvent.changeText(screen.getByTestId('stops-query'), ' doremus ');
    await settled(() => fireEvent.press(screen.getByTestId('stops-search')));
    await waitFor(() => expect(server.sponsored.search).toHaveBeenLastCalledWith({ kind: 'FUEL', near: { lng: 0, lat: 0 }, q: 'doremus', context: null }));
  });
});

describe('Phase 12 — the advertiser detail page', () => {
  it('truck details say who says so: “Advertiser says” until DrayVision verifies them', async () => {
    await bootApp();
    await planPortMove();
    await waitFor(() => expect(pins().length).toBe(1), { timeout: 3000 });
    await tapPin('sp-yard');
    await waitFor(() => screen.getByTestId('attr-TRUCK_PARKING_SPACES'));
    expect(screen.getByTestId('attr-TRUCK_PARKING_SPACES')).toHaveTextContent(/Truck parking spaces: 40/);
    expect(screen.getByTestId('attr-basis-TRUCK_PARKING_SPACES')).toHaveTextContent('Advertiser says');
    expect(screen.getByTestId('attr-basis-OVERNIGHT_PARKING')).toHaveTextContent('Verified by DrayVision 2026-11-20');
    fireEvent.press(screen.getByTestId('sponsored-detail-back'));
    expect(screen.queryByTestId('plan-sponsored-overlay')).toBeNull();
  });

  it('Call and Directions are counted for the advertiser (totals); Website is just a link; Directions plans an ordinary truck route', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const { server } = await bootApp();
    await settled(() => fireEvent.press(screen.getByTestId('tab-stops')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-fuel'));
    await settled(() => fireEvent.press(screen.getByTestId('sponsored-item-sp-fuel')));
    await waitFor(() => screen.getByTestId('sponsored-call'));
    expect(server.sponsored.listing).toHaveBeenCalledWith('sp-fuel', 'FUEL_STOP');

    await settled(() => fireEvent.press(screen.getByTestId('sponsored-call')));
    expect(server.sponsored.inquiry).toHaveBeenLastCalledWith('sp-fuel', { kind: 'CALL', context: 'FUEL_STOP' });
    expect(open).toHaveBeenLastCalledWith('tel:+19735550100');

    await settled(() => fireEvent.press(screen.getByTestId('sponsored-website')));
    expect(open).toHaveBeenLastCalledWith('https://example.com/');
    expect(server.sponsored.inquiry).toHaveBeenCalledTimes(1); // a website visit isn't an inquiry

    await settled(() => fireEvent.press(screen.getByTestId('sponsored-directions')));
    expect(server.sponsored.inquiry).toHaveBeenLastCalledWith('sp-fuel', { kind: 'DIRECTIONS', context: 'FUEL_STOP' });
    await waitFor(() => screen.getByTestId('plan-screen'));
    await waitFor(() => expect(server.route).toHaveBeenCalledTimes(1));
    // The same route request as any destination: no sponsored field, nothing that could steer it.
    const req = server.route.mock.calls[0]![0];
    expect(req.destination_coords).toEqual({ lng: -74.13, lat: 40.67 });
    expect(JSON.stringify(req)).not.toMatch(/sponsor|advertis|sp-fuel/i);
    open.mockRestore();
  });
});

describe('Phase 12 — breakdown help (parked)', () => {
  it('Reports → Breakdown help opens repair and tire services in the BREAKDOWN context, with labelled mobile mechanics / tire companies', async () => {
    const { server } = await bootApp();
    fireEvent.press(screen.getByTestId('tab-reports'));
    await settled(() => fireEvent.press(screen.getByTestId('breakdown-help')));
    expect(screen.getByTestId('screen-Stops')).toBeTruthy();
    await waitFor(() => screen.getByTestId('sponsored-item-sp-mech'));
    expect(server.sponsored.search).toHaveBeenLastCalledWith({ kind: 'REPAIR', near: { lng: 0, lat: 0 }, q: null, context: 'BREAKDOWN' });
    expectLabel(screen.getByTestId('sponsored-label-sp-mech'));
    expect(screen.queryByTestId('stops-kind-FUEL')).toBeNull(); // only what helps with a breakdown
    expect(screen.queryByTestId('stops-kind-YARD')).toBeNull();

    await settled(() => fireEvent.press(screen.getByTestId('stops-kind-TIRE')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-tire'));
    expect(server.sponsored.search).toHaveBeenLastCalledWith({ kind: 'TIRE', near: { lng: 0, lat: 0 }, q: null, context: 'BREAKDOWN' });

    // Leaving breakdown mode: an ordinary service search, where breakdown advertisers don't appear.
    await settled(() => fireEvent.press(screen.getByTestId('stops-exit-breakdown')));
    await waitFor(() => screen.getByTestId('sponsored-item-sp-svc'));
    expect(server.sponsored.search).toHaveBeenLastCalledWith({ kind: 'TIRE', near: { lng: 0, lat: 0 }, q: null, context: null });
    expect(screen.queryByTestId('sponsored-item-sp-tire')).toBeNull();
  });
});
