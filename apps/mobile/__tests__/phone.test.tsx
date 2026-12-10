import React from 'react';
import { AccessibilityInfo, Alert, StatusBar, StyleSheet, Text } from 'react-native';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { Route, RouteHazard } from '@drayvision/shared';
import App from '../src/App';
import { config } from '../src/config';
import {
  bottomOf,
  handleFrame,
  locateFrame,
  locateVisible,
  MAP_CONTROLS,
  nextSnapOnTap,
  phoneLayout,
  REFERENCE_DEVICES,
  rightOf,
  sheetTop,
  snapForRelease,
  snapOnActiveTabTap,
  snapOnTabSwitch,
  SNAPS,
  type Frame,
  type Insets,
  type PhoneLayout,
  type Size,
} from '../src/phone/layout';
import { SheetHost } from '../src/phone/SheetHost';
import { springAt } from '../src/phone/spring';
import { arrivalLine, feetInches, routeFit, routeOptionNames, tripStats, truckSummary } from '../src/phone/trip';
import { liveStatusOf } from '../src/phone/useLiveFeeds';
import { DRIVING_HINT, LOCK_NOTICE } from '../src/safety/parkedGate';
import { colors } from '../src/theme';
import { fakeApi, memoryStore } from './fakeApi';
import { estimatedToll, lRoute, north, profile, response } from './fixtures';
import { boot, dragHandle, fakeGps, metricsFor, planTo, sheetHeight, sheetSnap, tapHandle } from './harness';

/**
 * Addendum v1.3 — the iPhone layout. Geometry is checked on the four reference screens (375 /
 * 393 / 430 pt wide, with and without a home indicator); behaviour on the 393 × 852 design size.
 * The insets are the commonly published portrait values for each model; a simulator run on real
 * devices is still part of the acceptance checklist (docs: README "Addendum v1.3").
 */

type Device = { screen: Size; insets: Insets };
const DEVICES = Object.entries(REFERENCE_DEVICES) as Array<[string, Device]>;
const IPHONE_15: Device = REFERENCE_DEVICES['iPhone 15 / 16, 393 × 852'];
const layoutOf = (d: Device): PhoneLayout => phoneLayout(d.screen, d.insets);
const p = config.phone;

/** A deliberately generous display-corner radius for every Face ID iPhone; the SE's corners are square. */
const cornerRadius = (d: Device): number => (d.insets.bottom > 0 ? 64 : 0);
const insideRoundedScreen = (x: number, y: number, s: Size, r: number): boolean => {
  if (x < 0 || y < 0 || x > s.width || y > s.height) return false;
  const cx = Math.min(Math.max(x, r), s.width - r);
  const cy = Math.min(Math.max(y, r), s.height - r);
  return Math.hypot(x - cx, y - cy) <= r + 1e-9;
};
const corners = (f: Frame): Array<[number, number]> => [
  [f.x, f.y],
  [rightOf(f), f.y],
  [f.x, bottomOf(f)],
  [rightOf(f), bottomOf(f)],
];

/** Every tappable thing in the layout, at a given sheet snap. */
function tappables(l: PhoneLayout, snap: (typeof SNAPS)[number]): Array<[string, Frame]> {
  const h = l.sheet.heights[snap];
  return [
    ['toggle', l.toggle],
    ['search', l.search],
    ...l.tabs.map((t, i): [string, Frame] => [`tab ${i}`, t]),
    ['GO', l.go],
    ['handle', handleFrame(l, h)],
    ...(snap === 'peek' ? MAP_CONTROLS.map((k): [string, Frame] => [`map button ${k}`, l.controls.cells[k]]) : []),
    ...(locateVisible(l, h) && snap !== 'full' ? [['locate', locateFrame(l, h)] as [string, Frame]] : []),
  ];
}

/** A low-clearance structure on a route, as the safety layer reports it. */
const lowBridge = (id: string, value: number, verdict: RouteHazard['verdict']): RouteHazard => ({
  hazard: {
    id,
    type: 'LOW_CLEARANCE',
    location: { lng: 0, lat: 0.005 },
    applies: 'UNDER',
    value,
    restriction: null,
    hazmat_classes: [],
    description: 'low bridge',
    structure: null,
    provenance: {
      source_id: 'fhwa-nbi-nj',
      source_name: 'FHWA National Bridge Inventory (NJDOT submission)',
      source_kind: 'STATE_DOT',
      source_date: '2024-06-01',
      dataset_version: 'NBI 2025',
      source_record_id: id,
      retrieved_at: '2026-11-30T00:00:00Z',
      url: 'https://www.fhwa.dot.gov/bridge/nbi/2025/delimited/NJ25.txt',
      rights_id: 'fhwa-nbi',
    },
    confidence: 'HIGH',
    retired: false,
  },
  distance_along_route_m: 500,
  verdict,
  reason: verdict === 'WARNING' ? 'Tight clearance for your truck' : 'Clears your truck',
});
const withBridges = (r: Route, ...hazards: RouteHazard[]): Route => ({ ...r, safety_result: { ...r.safety_result, hazards } });

describe('Addendum v1.3 layout on 375 / 393 / 430 pt screens', () => {
  it.each(DEVICES)('%s: nothing tappable under the island, the home indicator or the rounded corners; no horizontal overflow', (_n, d) => {
    const l = layoutOf(d);
    for (const snap of SNAPS) {
      for (const [name, f] of tappables(l, snap)) {
        expect({ name, snap, top: f.y >= d.insets.top, bottom: bottomOf(f) <= d.screen.height - d.insets.bottom }).toEqual({ name, snap, top: true, bottom: true });
        expect({ name, snap, corners: corners(f).every(([x, y]) => insideRoundedScreen(x, y, d.screen, cornerRadius(d))) }).toEqual({ name, snap, corners: true });
      }
    }
    // No frame wider than the screen (no horizontal scroll at 375–430 pt).
    for (const f of [l.statusRow, l.search, l.banner, l.attribution, l.tabBar, l.controls.frame, l.go, { x: l.sheet.x, y: 0, width: l.sheet.width, height: 1 }]) {
      expect(f.x).toBeGreaterThanOrEqual(0);
      expect(rightOf(f)).toBeLessThanOrEqual(d.screen.width);
    }
  });

  it.each(DEVICES)('%s: every target ≥ 44 pt; GO ≥ 48 pt tall; search text ≥ 16 pt', (_n, d) => {
    const l = layoutOf(d);
    for (const [name, f] of tappables(l, 'peek')) {
      expect({ name, w: f.width >= p.minTarget, h: f.height >= p.minTarget }).toEqual({ name, w: true, h: true });
    }
    expect(l.go.height).toBeGreaterThanOrEqual(48);
    expect(p.searchFontSize).toBeGreaterThanOrEqual(16);
    expect(p.minFontSize).toBeGreaterThanOrEqual(12);
    expect(p.reportCardMinHeight).toBeGreaterThanOrEqual(84);
  });

  it.each(DEVICES)('%s: thumb reach — only search and the toggle in the top third; GO, tab bar and the peek handle in the bottom half', (_n, d) => {
    const l = layoutOf(d);
    const H = d.screen.height;
    for (const snap of SNAPS) {
      for (const [name, f] of tappables(l, snap)) {
        if (name === 'search' || name === 'toggle' || (name === 'handle' && snap !== 'peek')) continue;
        expect({ name, snap, belowTopThird: f.y >= l.topThird }).toEqual({ name, snap, belowTopThird: true });
      }
    }
    expect(l.search.y).toBeLessThan(l.topThird);
    expect(l.go.y).toBeGreaterThanOrEqual(H / 2);
    expect(l.tabBar.y).toBeGreaterThanOrEqual(H / 2);
    expect(handleFrame(l, l.sheet.heights.peek).y).toBeGreaterThanOrEqual(H / 2);
    // Above peek the handle rises (the half / full sheet needs the room): the tab bar, in the
    // bottom half, collapses it — re-tapping the tab you are on goes back to peek.
    expect(snapOnActiveTabTap('half')).toBe('peek');
    expect(snapOnActiveTabTap('full')).toBe('peek');
  });

  it.each(DEVICES)('%s: three snaps — peek ≈ 178, half ≈ 47 %%, full = below the search / banner zone; never over the tab bar', (_n, d) => {
    const l = layoutOf(d);
    const { peek, half, full } = l.sheet.heights;
    expect(SNAPS).toEqual(['peek', 'half', 'full']);
    expect(peek).toBe(178);
    expect(Math.abs(half - 0.47 * d.screen.height)).toBeLessThanOrEqual(0.02 * d.screen.height);
    expect(peek).toBeLessThan(half);
    expect(half).toBeLessThan(full);
    expect(sheetTop(l, full)).toBeGreaterThanOrEqual(bottomOf(l.attribution)); // banner + attribution never covered
    expect(sheetTop(l, full)).toBeGreaterThan(bottomOf(l.banner));
    expect(l.sheet.bottom).toBeLessThanOrEqual(l.tabBar.y); // never covers the tab bar
    expect(l.sheet.x).toBeGreaterThanOrEqual(d.insets.left);
    // The right-edge buttons sit between the top third and the peek sheet.
    expect(l.controls.frame.y).toBeGreaterThanOrEqual(l.topThird);
    expect(bottomOf(l.controls.frame)).toBeLessThanOrEqual(sheetTop(l, peek));
  });

  it.each(DEVICES)('%s: the locate button rides on the sheet at every height (visible at peek and half)', (_n, d) => {
    const l = layoutOf(d);
    const { peek, half } = l.sheet.heights;
    for (const h of [peek, (peek + half) / 2, half]) {
      expect(bottomOf(locateFrame(l, h)) + p.gap).toBeCloseTo(sheetTop(l, h), 6);
      expect(locateVisible(l, h)).toBe(true);
    }
    expect(locateVisible(l, l.sheet.heights.full)).toBe(false); // it would enter the top third
  });

  it('the 393 × 852 design size: one right-edge column of map buttons; the 375-wide phones get a 2 × 2 cluster', () => {
    expect(layoutOf(IPHONE_15).controls.columns).toBe(1);
    expect(layoutOf(REFERENCE_DEVICES['iPhone 15 Pro Max / 16 Plus, 430 × 932']).controls.columns).toBe(1);
    expect(layoutOf(REFERENCE_DEVICES['iPhone 13 mini, 375 × 812']).controls.columns).toBe(2);
    expect(layoutOf(REFERENCE_DEVICES['iPhone SE (3rd gen), 375 × 667']).controls.columns).toBe(2);
    expect(layoutOf(IPHONE_15).sheet.heights).toEqual({ peek: 178, half: 400, full: 475 });
  });
});

describe('sheet rules (pure)', () => {
  const heights = { peek: 178, half: 400, full: 475 };
  it('a release settles on the nearest snap; a fling goes one further in its direction', () => {
    expect(snapForRelease(heights, 270, 0)).toBe('peek');
    expect(snapForRelease(heights, 300, 0)).toBe('half');
    expect(snapForRelease(heights, 450, 0.2)).toBe('full');
    expect(snapForRelease(heights, 190, 0.8)).toBe('half');
    expect(snapForRelease(heights, 410, 0.8)).toBe('full');
    expect(snapForRelease(heights, 390, -0.8)).toBe('peek');
    expect(snapForRelease(heights, 470, -0.8)).toBe('half');
  });
  it('tap cycles peek → half → full → peek; a tab switch opens peek to half and leaves half / full', () => {
    expect([nextSnapOnTap('peek'), nextSnapOnTap('half'), nextSnapOnTap('full')]).toEqual(['half', 'full', 'peek']);
    expect([snapOnTabSwitch('peek'), snapOnTabSwitch('half'), snapOnTabSwitch('full')]).toEqual(['half', 'half', 'full']);
  });
  it('the spring is critically damped: it starts where the sheet is, never overshoots, and lands exactly on the snap', () => {
    const opts = config.phone.spring;
    expect(springAt(0, 178, 400, 0, opts).value).toBe(178);
    let last = 178;
    let t = 0;
    for (; t < 3; t += 1 / 60) {
      const s = springAt(t, 178, 400, 0, opts);
      expect(s.value).toBeGreaterThanOrEqual(last - 1e-9);
      expect(s.value).toBeLessThanOrEqual(400);
      last = s.value;
      if (s.done) break;
    }
    expect(last).toBe(400);
    expect(t).toBeLessThan(1.5);
  });
});

describe('peek / half content (pure)', () => {

  it('feet and inches round toward safety: clearances down, the truck up', () => {
    expect(feetInches(4.27, 'down')).toBe('14′0″');
    expect(feetInches(4.11, 'up')).toBe('13′6″');
    expect(feetInches(4.1148, 'up')).toBe('13′6″');
    expect(feetInches(4.17, 'down')).toBe('13′8″');
  });

  it('fit strip: ✅ fits (the addendum’s wording), ⚠️ TIGHT in amber, cautions, and no bridges on file', () => {
    expect(routeFit(withBridges(lRoute('a'), lowBridge('b1', 4.27, 'CLEAR')), 4.11)).toEqual({
      tone: 'fits',
      text: '✅ Fits your truck — Lowest bridge 14′0″ · you: 13′6″ · weight & bans checked',
    });
    expect(routeFit(withBridges(lRoute('b', 'PASS_WITH_WARNINGS'), lowBridge('b2', 4.17, 'WARNING')), 4.11)).toEqual({
      tone: 'tight',
      text: '⚠️ TIGHT — Lowest bridge 13′8″ · you: 13′6″ · check the posted clearance',
    });
    expect(routeFit(lRoute('c', 'PASS_WITH_WARNINGS'), 4.11).tone).toBe('caution');
    expect(routeFit(lRoute('d'), 4.11).text).toBe('✅ Fits your truck — No low bridges on file · you: 13′6″ · weight & bans checked');
    expect(truckSummary(profile())).toBe('13′6″ · 80,000 lb · 5 axles');
  });

  it('arrival line and stats: "10:58 AM · 26 min — Port Newark · 11.4 mi · Tolls $8.50 est."', () => {
    const toll = estimatedToll('a') as Extract<Route['toll'], { status: 'ESTIMATED' }>;
    const r: Route = { ...lRoute('a'), duration_s: 26 * 60, distance_m: 18_346, toll: { ...toll, estimate: { ...toll.estimate, total: 8.5 } } };
    const now = new Date(2026, 11, 10, 10, 32, 0).getTime(); // local 10:32 AM, after the route's departure time
    expect(arrivalLine(r, 'Port Newark', 'granted', now)).toBe('10:58 AM · 26 min — Port Newark · 11.4 mi · Tolls $8.50 est.');
    expect(tripStats(r, 'granted', now)).toEqual([
      { key: 'arrive', label: 'Arrive', value: '10:58 AM' },
      { key: 'drive', label: 'Drive', value: '26 min' },
      { key: 'distance', label: 'Distance', value: '11.4 mi' },
      { key: 'tolls', label: 'Tolls est.', value: '$8.50' },
    ]);
    expect(arrivalLine({ ...r, toll: { status: 'NOT_REQUESTED' } }, 'Port Newark', 'declined', now)).toBe('10:58 AM · 26 min — Port Newark · 11.4 mi · Toll estimates off');
  });

  it('route options in plain words, each with its reason', () => {
    const best = { ...lRoute('best'), duration_s: 1500, distance_m: 18_000, has_toll: true };
    const noTolls = { ...lRoute('free', 'PASS_WITH_WARNINGS'), duration_s: 1800, distance_m: 19_000, has_toll: false };
    const tight = withBridges({ ...lRoute('tight', 'PASS_WITH_WARNINGS'), duration_s: 1600, distance_m: 16_000, has_toll: true }, lowBridge('t', 4.17, 'WARNING'));
    const names = routeOptionNames([best, noTolls, tight]);
    expect(names.map((n) => n.name)).toEqual(['Best for your truck', 'No tolls', 'Shorter, but tight bridge']);
    expect(names.every((n) => n.reason.length > 0)).toBe(true);
  });

  it('the data pill: LIVE only when every feed is fresh; stale, never-polled, off or unreachable is NOT LIVE', () => {
    const f = (feed_id: string, status: 'OK' | 'STALE' | 'NEVER' | 'DISABLED') => ({ feed_id, status, last_success_at: null, last_attempt_at: null });
    expect(liveStatusOf([f('ny511', 'OK'), f('nj511', 'OK')]).state).toBe('live');
    expect(liveStatusOf([f('ny511', 'OK'), f('nj511', 'STALE')])).toMatchObject({ state: 'not-live', summary: 'Not live: NJ511 stale. Traffic shown may be out of date.' });
    expect(liveStatusOf([f('ny511', 'NEVER')]).state).toBe('not-live');
    expect(liveStatusOf([f('ny511', 'DISABLED')]).state).toBe('not-live');
    expect(liveStatusOf([]).state).toBe('not-live');
    expect(liveStatusOf(null).summary).toMatch(/can’t reach DrayVision/);
  });
});

// ---- Rendered app, at the 393 × 852 design size ------------------------------------------------

const boot15 = (opts: Parameters<typeof boot>[0] = {}) => boot({ device: IPHONE_15, ...opts });
/** Press, then let whatever the new view loads (directory, reports, terminals) settle. */
const pressSettled = (testID: string) =>
  act(async () => {
    fireEvent.press(screen.getByTestId(testID));
  });
const style = (testID: string, hidden = false) => StyleSheet.flatten(screen.getByTestId(testID, { includeHiddenElements: hidden }).props.style);
const visibility = (layerId: string): string => screen.getByTestId(`layer-${layerId}`).props.layout.visibility;

describe('the sheet in the app', () => {
  it('starts at peek: fit strip + arrival line + GO only — the body is hidden from touch and VoiceOver', async () => {
    await boot15();
    expect(sheetSnap()).toBe('peek');
    expect(sheetHeight()).toBe(178);
    expect(screen.getByTestId('fit-strip')).toHaveTextContent('🚚 Every route is checked for your truck — 13′6″ · 80,000 lb · 5 axles');
    expect(screen.getByTestId('truck-summary')).toHaveTextContent('· 13′6″ · 80,000 lb · 5 axles');
    expect(screen.getByTestId('arrival-line')).toHaveTextContent('Long-press the map to set a destination');
    expect(screen.getByTestId('go-unavailable').props.accessibilityState).toMatchObject({ disabled: true });
    expect(screen.queryByTestId('map-tab-body')).toBeNull();
    expect(screen.getByTestId('sheet-body', { includeHiddenElements: true }).props.pointerEvents).toBe('none');
  });

  it('tap and drag reach all three snaps, a fling goes one further, and the locate button tracks the sheet', async () => {
    await boot15();
    const l = layoutOf(IPHONE_15);
    const H = l.sheet.heights;
    const locateTop = () => style('locate-button', true).top as number;

    for (const s of ['half', 'full', 'peek'] as const) {
      tapHandle();
      expect(sheetSnap()).toBe(s);
      expect(sheetHeight()).toBe(H[s]);
      expect(style('sheet').top).toBe(sheetTop(l, H[s]));
    }
    expect(locateTop()).toBe(locateFrame(l, H.peek).y);

    // Mid-drag: the sheet and the locate button follow the finger.
    const handle = screen.getByTestId('sheet-handle');
    fireEvent(handle, 'responderGrant', { nativeEvent: { pageY: 600, timestamp: 1000 } });
    fireEvent(handle, 'responderMove', { nativeEvent: { pageY: 500, timestamp: 1400 } });
    expect(sheetHeight()).toBe(H.peek + 100);
    expect(locateTop()).toBe(locateFrame(l, H.peek + 100).y);
    fireEvent(handle, 'responderRelease', { nativeEvent: { pageY: 500, timestamp: 1400 } });
    expect(sheetSnap()).toBe('peek'); // nearer peek than half

    dragHandle(600, 370, 600); // slow drag up 230 pt → nearest is half
    expect(sheetSnap()).toBe('half');
    expect(locateTop()).toBe(locateFrame(l, H.half).y);
    dragHandle(400, 370, 30); // a short fast flick up → full
    expect(sheetSnap()).toBe('full');
    expect(screen.queryByTestId('locate-button')).toBeNull(); // hidden at full (it would enter the top third)
    expect(style('locate-button', true).opacity).toBe(0);
    dragHandle(300, 600, 900); // slow drag down 300 pt → peek
    expect(sheetSnap()).toBe('peek');
    tapHandle();
    dragHandle(400, 420, 20); // fast flick down from half → peek
    expect(sheetSnap()).toBe('peek');
  });

  it('VoiceOver: the handle is an adjustable "Trip sheet" — swipe up / down, double-tap cycles', async () => {
    await boot15();
    const handle = screen.getByRole('adjustable', { name: 'Trip sheet' });
    const act11y = (actionName: string) => fireEvent(handle, 'accessibilityAction', { nativeEvent: { actionName } });
    act11y('increment');
    expect(sheetSnap()).toBe('half');
    act11y('increment');
    expect(sheetSnap()).toBe('full');
    act11y('decrement');
    expect(sheetSnap()).toBe('half');
    act11y('activate');
    expect(sheetSnap()).toBe('full');
    expect(screen.getByTestId('sheet-handle').props.accessibilityValue).toEqual({ text: 'Full' });
  });

  it('switching tabs from peek opens the sheet to half; half and full stay; re-tapping the open tab collapses it', async () => {
    await boot15();
    await pressSettled('tab-stops');
    expect(sheetSnap()).toBe('half');
    expect(screen.getByTestId('screen-Stops')).toBeTruthy();
    expect(style('tab-stops').backgroundColor).toBe(colors.blue); // the active tab is a filled blue pill
    expect(screen.getByTestId('tab-stops').props.accessibilityState).toMatchObject({ selected: true });
    tapHandle();
    expect(sheetSnap()).toBe('full');
    await pressSettled('tab-port');
    expect(sheetSnap()).toBe('full');
    expect(screen.getByTestId('screen-Port')).toBeTruthy();
    await pressSettled('tab-port');
    expect(sheetSnap()).toBe('peek');
    await pressSettled('tab-port');
    expect(sheetSnap()).toBe('half');
  });

  it('springs between snaps unless the system Reduce Motion setting is on', async () => {
    jest.useFakeTimers();
    try {
      (AccessibilityInfo.isReduceMotionEnabled as jest.Mock).mockResolvedValueOnce(false);
      const l = layoutOf(IPHONE_15);
      function Harness() {
        const [snap, setSnap] = React.useState<(typeof SNAPS)[number]>('peek');
        return <SheetHost layout={l} snap={snap} onSnap={setSnap} body={<Text>body</Text>} peekBar={<Text>peek</Text>} onLocate={() => undefined} locateEnabled />;
      }
      render(<Harness />);
      await act(async () => undefined);
      tapHandle();
      act(() => {
        jest.advanceTimersByTime(80);
      });
      const mid = sheetHeight();
      expect(mid).toBeGreaterThan(l.sheet.heights.peek);
      expect(mid).toBeLessThan(l.sheet.heights.half);
      const seen: number[] = [];
      for (let i = 0; i < 100; i++) {
        act(() => {
          jest.advanceTimersByTime(16);
        });
        seen.push(sheetHeight());
      }
      expect(Math.max(...seen)).toBeLessThanOrEqual(l.sheet.heights.half); // no overshoot
      expect(sheetHeight()).toBe(l.sheet.heights.half);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('trip setup on the phone', () => {
  const routeA = (): Route => ({
    ...withBridges(lRoute('route-a'), lowBridge('b-a', 4.27, 'CLEAR')),
    duration_s: 26 * 60,
    distance_m: 18_346,
    has_toll: true,
    toll: estimatedToll('route-a'),
  });
  const routeB = (): Route => ({
    ...withBridges(lRoute('route-b', 'PASS_WITH_WARNINGS'), lowBridge('b-b', 4.17, 'WARNING')),
    duration_s: 28 * 60,
    distance_m: 16_900,
    has_toll: false,
  });

  it('rule 5: the fit strip, arrival line and stats describe the selected option — and change together', async () => {
    const { gps, server } = await boot15({ store: memoryStore({ 'drayvision.tolls.consent.v1': 'granted' }) });
    server.route.mockResolvedValueOnce(response(routeA(), routeB()));
    await planTo(gps);
    await waitFor(() => screen.getByTestId('route-card-route-a'));
    expect(sheetSnap()).toBe('half'); // the route options open the sheet

    expect(within(screen.getByTestId('route-card-route-a')).getByTestId('route-option-name')).toHaveTextContent('Best for your truck');
    expect(within(screen.getByTestId('route-card-route-b')).getByTestId('route-option-name')).toHaveTextContent('No tolls');
    expect(screen.getByTestId('fit-strip')).toHaveTextContent('✅ Fits your truck — Lowest bridge 14′0″ · you: 13′6″ · weight & bans checked');
    expect(style('my-truck-chip').backgroundColor).toBe('#15803d');
    expect(screen.getByTestId('arrival-line')).toHaveTextContent(/^\d{1,2}:\d{2} [AP]M · 26 min — your destination · 11\.4 mi · Tolls \$21\.50 est\.$/);
    expect(screen.getByTestId('stat-drive').props.accessibilityLabel).toBe('Drive: 26 min');
    expect(screen.getByTestId('stat-distance').props.accessibilityLabel).toBe('Distance: 11.4 mi');
    expect(screen.getByTestId('stat-tolls').props.accessibilityLabel).toBe('Tolls est.: $21.50');
    expect(screen.getByTestId('turn-banner').props.accessibilityLabel).toBe('First turn, in 0.7 mi: Turn right onto Port St.');
    expect(style('start-nav').height).toBeGreaterThanOrEqual(48);

    fireEvent.press(screen.getByTestId('route-card-route-b'));
    expect(screen.getByTestId('fit-strip')).toHaveTextContent('⚠️ TIGHT — Lowest bridge 13′8″ · you: 13′6″ · check the posted clearance');
    expect(style('my-truck-chip').backgroundColor).toBe('#b45309'); // amber
    expect(screen.getByTestId('arrival-line')).toHaveTextContent(/· 28 min — your destination · 10\.5 mi$/);
    expect(screen.getByTestId('stat-drive').props.accessibilityLabel).toBe('Drive: 28 min');
    expect(screen.getByTestId('stat-distance').props.accessibilityLabel).toBe('Distance: 10.5 mi');
    expect(screen.getByTestId('stat-tolls').props.accessibilityLabel).toBe('Tolls est.: —');

    // Back at peek, the Bridges button counts the low bridges on the selected option.
    fireEvent.press(screen.getByTestId('tab-plan'));
    expect(sheetSnap()).toBe('peek');
    expect(screen.getByTestId('bridges-badge')).toHaveTextContent('1');
  });

  it('search pill: type → Go → pick a facility → previewed at its truck entrance and routed for your truck', async () => {
    const { gps, server } = await boot15();
    await gps.push(0, 0);
    expect(style('search-input').fontSize).toBeGreaterThanOrEqual(16);
    fireEvent.changeText(screen.getByTestId('search-input'), '1 Fixture Way');
    await act(async () => {
      fireEvent.press(screen.getByTestId('search-go'));
    });
    expect(server.resolveDestination).toHaveBeenCalledWith('1 Fixture Way');
    expect(sheetSnap()).toBe('half');
    await act(async () => {
      fireEvent.press(screen.getByTestId('search-match-fac-1'));
    });
    expect(server.facilityPreview).toHaveBeenCalledWith('fac-1', expect.anything());
    await waitFor(() => screen.getByTestId('route-card-route-1'));
    expect(screen.getByTestId('arrival-line')).toHaveTextContent(/ — Port Fixture Terminal · /);
    expect(screen.getByTestId('search-input').props.value).toBe('Port Fixture Terminal');
  });

  it('a trip: the Map tab becomes turn-by-turn — navigation only while moving; parked, the tabs return and offer "▶ Trip" back', async () => {
    const { gps } = await boot15();
    await planTo(gps);
    await waitFor(() => screen.getByTestId('route-card-route-1'));
    await act(async () => {
      fireEvent.press(screen.getByTestId('start-nav'));
    });
    await waitFor(() => screen.getByTestId('maneuver-banner'));
    expect(screen.getByTestId('phone-guidance')).toBeTruthy();
    expect(screen.queryByTestId('sheet')).toBeNull();
    expect(screen.queryByTestId('tab-bar')).toBeNull(); // not confirmed parked: navigation only
    expect(screen.queryByTestId('search-input')).toBeNull();
    expect(screen.getByTestId('driver-mode')).toBeTruthy();

    await gps.park(0, north(10));
    expect(screen.getByTestId('tab-bar')).toBeTruthy();
    await pressSettled('tab-stops');
    expect(screen.getByTestId('screen-Stops')).toBeTruthy();
    expect(screen.getByTestId('arrival-line')).toHaveTextContent(/left$/);
    fireEvent.press(screen.getByTestId('back-to-trip'));
    expect(screen.getByTestId('phone-guidance')).toBeTruthy();

    // Parked, but the driver says Driving: navigation only again.
    fireEvent.press(screen.getByTestId('driver-mode-driving'));
    expect(screen.queryByTestId('tab-bar')).toBeNull();
  });
});

describe('map buttons, Parked / Driving and the data pill', () => {
  it('rule 3: Bridges / Cams / Parking / Scales toggle their layers; Cams is parked-only, with the plain-language notice', async () => {
    const { gps } = await boot15();
    for (const k of MAP_CONTROLS) expect(screen.getByTestId(`map-control-${k}`).props.accessibilityRole).toBe('switch');
    expect(visibility('dv-hazards')).toBe('visible');
    fireEvent.press(screen.getByTestId('map-control-bridges'));
    expect(visibility('dv-hazards')).toBe('none');
    expect(screen.getByTestId('map-control-bridges').props.accessibilityState).toMatchObject({ checked: false });
    fireEvent.press(screen.getByTestId('map-control-bridges'));
    expect(visibility('dv-hazards')).toBe('visible');

    const kinds = (): string[] => (screen.getByTestId('layer-dv-entrances').props.filter as [string, unknown, [string, string[]]])[2][1];
    fireEvent.press(screen.getByTestId('map-control-parking'));
    expect(kinds()).not.toContain('TRUCK_PARKING');
    fireEvent.press(screen.getByTestId('map-control-scales'));
    expect(kinds()).not.toContain('SCALE');
    fireEvent.press(screen.getByTestId('map-control-parking'));
    expect(kinds()).toContain('TRUCK_PARKING');

    // Moving: Cams shows a lock and the notice; nothing is drawn.
    await gps.push(0, 0, 12);
    fireEvent.press(screen.getByTestId('map-control-cameras'));
    expect(screen.getByTestId('map-controls-notice')).toHaveTextContent(LOCK_NOTICE.cameras);
    expect(screen.getByTestId('map-control-cameras').props.accessibilityLabel).toMatch(/locked/);
    expect(visibility('dv-cameras')).toBe('none');
    await gps.park();
    expect(visibility('dv-cameras')).toBe('visible');

    // Above peek the sheet covers the right edge: the buttons step aside.
    tapHandle();
    expect(screen.queryByTestId('map-control-bridges')).toBeNull();
  });

  it('rule 9: Driving locks cameras and report buttons with the plain-language notice; Parked hands back to the motion check', async () => {
    const { gps } = await boot15();
    await gps.park();
    await pressSettled('tab-reports');
    expect(screen.getByTestId('report-kind-WRONG_CLEARANCE')).toBeTruthy();
    expect(style('report-kind-WRONG_CLEARANCE').minHeight).toBeGreaterThanOrEqual(84);

    fireEvent.press(screen.getByTestId('driver-mode-driving'));
    expect(screen.getByTestId('reports-locked')).toBeTruthy();
    expect(screen.getByTestId('driving-hint')).toHaveTextContent(DRIVING_HINT);
    expect(screen.queryByTestId('report-kind-WRONG_CLEARANCE')).toBeNull();
    fireEvent.press(screen.getByTestId('tab-reports')); // collapse to peek: the map buttons are back
    fireEvent.press(screen.getByTestId('map-control-cameras'));
    expect(screen.getByTestId('map-controls-notice')).toHaveTextContent(LOCK_NOTICE.cameras);
    expect(visibility('dv-cameras')).toBe('none');

    fireEvent.press(screen.getByTestId('driver-mode-parked'));
    expect(visibility('dv-cameras')).toBe('visible'); // the phone already confirmed the truck is parked
    await pressSettled('tab-reports');
    expect(screen.getByTestId('report-kind-WRONG_CLEARANCE')).toBeTruthy();
  });

  it('Parked never unlocks a moving truck: it waits for the motion check, and says so', async () => {
    const { gps } = await boot15();
    await gps.push(0, 0, 12);
    expect(screen.getByTestId('driver-mode-parked').props.accessibilityState).toMatchObject({ checked: true });
    expect(screen.getByTestId('driver-mode-awaiting')).toBeTruthy();
    expect(screen.getByTestId('driver-mode-parked').props.accessibilityLabel).toMatch(/waiting for the phone to confirm/);
    await pressSettled('tab-reports');
    expect(screen.getByTestId('reports-locked')).toBeTruthy();
  });

  it('rule 10: the data pill reads LIVE from our API’s feed health, and NOT LIVE when a feed is stale or the API is unreachable', async () => {
    const run = async (setup: (api: ReturnType<typeof fakeApi>['api']) => void, expected: string, label: RegExp) => {
      const server = fakeApi([profile()]);
      setup(server.api);
      render(<App locationSource={fakeGps().source} api={server.api} store={memoryStore()} initialMetrics={metricsFor(IPHONE_15)} />);
      await waitFor(() => expect(screen.getByTestId('live-pill')).toHaveTextContent(expected));
      expect(screen.getByTestId('live-pill').props.accessibilityLabel).toMatch(label);
      screen.unmount();
    };
    await run(() => undefined, 'LIVE', /^Live: every traffic feed updated recently\.$/);
    const now = new Date().toISOString();
    await run(
      (api) =>
        (api.liveFeeds as jest.Mock).mockResolvedValue([
          { feed_id: 'ny511', status: 'OK', last_success_at: now, last_attempt_at: now },
          { feed_id: 'nj511', status: 'STALE', last_success_at: now, last_attempt_at: now },
        ]),
      'NOT LIVE',
      /NJ511 stale/,
    );
    await run((api) => (api.liveFeeds as jest.Mock).mockRejectedValue(new Error('offline')), 'NOT LIVE', /can’t reach DrayVision/);
  });

  it('VoiceOver labels on the icon-only controls (map buttons, locate, voice search)', async () => {
    const { gps } = await boot15();
    await gps.push(-74.1, 40.7);
    for (const name of [/^Bridges and truck restrictions layer/, /^Traffic cameras layer/, /^Truck parking layer/, /^Scales layer/]) {
      expect(screen.getByRole('switch', { name })).toBeTruthy();
    }
    const locate = screen.getByRole('button', { name: 'Center the map on my location' });
    const voice = screen.getByRole('button', { name: 'Voice search' });
    expect(screen.getByRole('button', { name: 'Search' })).toBeTruthy();
    expect(screen.getByLabelText('Where to? Delivery address or facility')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Driving' })).toBeTruthy();

    const camera = (jest.requireMock('@maplibre/maplibre-react-native') as { __cameraApi: { easeTo: jest.Mock } }).__cameraApi;
    camera.easeTo.mockClear();
    fireEvent.press(locate);
    expect(camera.easeTo).toHaveBeenCalledWith({ center: [-74.1, 40.7], duration: 600 });

    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    fireEvent.press(voice);
    expect(alert).toHaveBeenCalledWith('Voice search', expect.stringMatching(/isn’t available yet/));
    alert.mockRestore();
  });
});

describe('launch: light status bar on the app navy (the native equivalent of the web clip; Info.plist + launch screen are checked in test/iphone.test.ts)', () => {
  it('the app draws on navy #07182e under a light-content status bar', async () => {
    await boot15();
    expect(screen.UNSAFE_getByType(StatusBar).props.barStyle).toBe('light-content');
    expect(style('phone-shell').backgroundColor).toBe('#07182e');
    expect(colors.navy).toBe('#07182e');
  });
});
