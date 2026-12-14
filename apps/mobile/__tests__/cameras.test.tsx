import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Image, Linking, StyleSheet } from 'react-native';
import type { CameraOnRoute, CameraStill as Still } from '@drayvision/shared';
import App from '../src/App';
import { ApiProvider } from '../src/api/ApiContext';
import { CameraStill } from '../src/cameras/CameraStill';
import { formatImageTime } from '../src/cameras/format';
import { LocationProvider } from '../src/location/LocationContext';
import { LOCK_NOTICE, navigationOnly, parkedGate, PARKED_SURFACES } from '../src/safety/parkedGate';
import { fakeApi, memoryStore } from './fakeApi';
import { embedCamera, linkCamera, lRoute, north, okStill, onRoute, profile } from './fixtures';
import { fakeGps, longPress } from './harness';

/**
 * Phase 8 acceptance (mobile): LINK_ONLY cameras render as a link-out with no embedded image,
 * every rendered camera image carries a visible timestamp, camera browsing is unavailable
 * during active navigation while moving, and one shared parked gate serves cameras, previews,
 * uploads and sponsored content.
 */

const BRIDGE = embedCamera('fixture-dot:bridge-1');
const TUNNEL = linkCamera('fixture-link:tunnel-1', {
  condition: { summary: 'Crash, right lane closed', as_of: '2026-11-06T12:57:00.000Z', attribution: 'powered by 511NY', more: 1 },
});
const RAMP = embedCamera('fixture-dot:ramp-1', { kind: 'INTERCHANGE', category: 'INTERCHANGE_BOTTLENECK', roadway: 'NJ Turnpike Exit 13A', direction: null });
const PORT = embedCamera('fixture-dot:port-1', { kind: 'PORT_APPROACH', category: 'PORT_APPROACH', roadway: 'Corbin St', direction: 'Toward Port Newark' });
/** On the L-route, nearest-first, as the server's corridor endpoint orders them. */
const CORRIDOR: CameraOnRoute[] = [onRoute(BRIDGE, 300), onRoute(TUNNEL, 650), onRoute(RAMP, 1200), onRoute(PORT, 2100)];
const EMBEDDED = [BRIDGE, RAMP, PORT];

/** Wait real time inside act, so refresh timers that fire meanwhile are accounted for. */
const sleep = (ms: number) =>
  act(async () => {
    await new Promise<void>((r) => setTimeout(() => r(), ms));
  });
/** Run an action that starts async work (fetches) and let that work land inside act. */
const settled = (fn: () => unknown) =>
  act(async () => {
    await fn();
  });

/**
 * A server with four cameras on the route. Stills come back with a fixed timestamp (so the test
 * knows what the screen must say) and a short next_refresh_at (so a missed timer cleanup shows up
 * within a second). The ramp camera's source gives no capture time.
 */
function cameraServer(refreshMs = 30_000) {
  const server = fakeApi([profile()]);
  const takenAt = new Date(Date.now() - 20_000).toISOString();
  server.cameraCorridor.mockImplementation(async (_geometry, from) => ({
    cameras: CORRIDOR.filter((c) => c.distance_along_route_m >= from),
    registry_version: 'test-cameras-1',
    as_of: new Date().toISOString(),
  }));
  server.cameraStill.mockImplementation(async (id: string) =>
    okStill(id, { timestamp: takenAt, timestamp_kind: id === RAMP.id ? 'RETRIEVED' : 'CAPTURED', next_refresh_at: new Date(Date.now() + refreshMs).toISOString() }),
  );
  return { server, takenAt };
}

/** Plan a trip to the end of the L-route and open "Cameras on route" in the planning view. */
async function planningCameras(opts: { moving?: boolean; refreshMs?: number } = {}) {
  const gps = fakeGps();
  const { server, takenAt } = cameraServer(opts.refreshMs);
  render(<App locationSource={gps.source} api={server.api} store={memoryStore()} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  if (opts.moving) for (let i = 0; i < 4; i++) await gps.push(0, 0, 12);
  else await gps.park(0, 0);
  longPress(0.01, 0.01);
  const find = await screen.findByTestId('find-route');
  await settled(() => fireEvent.press(find));
  const show = await screen.findByTestId('plan-show-cameras');
  await settled(() => fireEvent.press(show));
  return { gps, server, takenAt };
}

/** The acceptance check: every camera image on screen has its timestamp next to it, visible, in large type. */
function expectEveryCameraImageTimestamped(takenAt: string) {
  const images = screen.UNSAFE_queryAllByType(Image);
  expect(images.length).toBeGreaterThan(0);
  for (const img of images) {
    const id = String(img.props.testID).replace(/^camera-image-/, '');
    const item = screen.getByTestId(`camera-item-${id}`); // the image belongs to a camera on screen...
    const stamp = within(item).getByTestId(`camera-timestamp-${id}`); // ...that shows its time
    const style = StyleSheet.flatten(stamp.props.style);
    expect(style.fontSize).toBeGreaterThanOrEqual(22); // large type: body text here is 13–18
    expect(stamp).toBeVisible();
    const kind = id === RAMP.id ? 'Received' : 'Taken';
    expect(stamp).toHaveTextContent(`${kind} ${formatImageTime(takenAt, new Date())}`);
    expect(String(stamp.props.children.join(''))).toMatch(/^(Taken|Received) (\w{3} \d{1,2}, )?\d{1,2}:\d{2}:\d{2} (AM|PM)$/);
  }
}

afterEach(() => jest.restoreAllMocks());

describe('planning view: cameras along the route corridor, nearest-first', () => {
  it('lists each camera with its group, location and distance, in the order the server ranked them', async () => {
    const { server } = await planningCameras();
    await screen.findByTestId('route-cameras');
    expect(server.cameraCorridor).toHaveBeenCalledWith(lRoute().geometry, 0);
    expect(screen.getAllByTestId(/^camera-item-/).map((e) => e.props.testID)).toEqual(CORRIDOR.map((c) => `camera-item-${c.camera.id}`));
    const bridge = within(screen.getByTestId(`camera-item-${BRIDGE.id}`));
    expect(bridge.getByText('Highway / bridge / tunnel')).toBeTruthy();
    expect(bridge.getByText('0.2 mi ahead')).toBeTruthy();
    expect(bridge.getByText('I-95 · Northbound')).toBeTruthy();
    expect(within(screen.getByTestId(`camera-item-${PORT.id}`)).getByText('Port approach')).toBeTruthy();
    expect(within(screen.getByTestId(`camera-item-${PORT.id}`)).getByText('Corbin St · Toward Port Newark')).toBeTruthy();
  });

  it('every rendered camera image carries its timestamp, visible and in large type', async () => {
    const { server, takenAt } = await planningCameras();
    await waitFor(() => expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(EMBEDDED.length));
    expectEveryCameraImageTimestamped(takenAt);
    // Images come from OUR API's still endpoint, by camera id (never a camera source).
    expect(server.cameraStill.mock.calls.map((c) => c[0]).sort()).toEqual(EMBEDDED.map((c) => c.id).sort());
    // A source with no capture time is labelled honestly.
    const ramp = within(screen.getByTestId(`camera-item-${RAMP.id}`));
    expect(ramp.getByText(/The camera didn’t report when it took this image/)).toBeTruthy();
    expect(within(screen.getByTestId(`camera-item-${BRIDGE.id}`)).getByText('Image: Fixture DOT')).toBeTruthy(); // attribution
  });

  it('a LINK_ONLY camera renders as a link-out with no embedded image: name, location, conditions, official page', async () => {
    const { server } = await planningCameras();
    const item = await screen.findByTestId(`camera-item-${TUNNEL.id}`);
    const link = within(item);
    expect(link.getByTestId(`camera-linkout-${TUNNEL.id}`)).toBeTruthy();
    expect(link.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    expect(link.queryByTestId(/^camera-(image|timestamp)-/)).toBeNull();
    expect(server.cameraStill).not.toHaveBeenCalledWith(TUNNEL.id);
    expect(link.getByText(TUNNEL.name)).toBeTruthy();
    expect(link.getByText('Holland Tunnel')).toBeTruthy();
    // Last-known conditions in the agency's words, with when and who.
    expect(link.getByText('Reported nearby: Crash, right lane closed')).toBeTruthy();
    expect(link.getByText(new RegExp(`${formatImageTime(TUNNEL.condition!.as_of, new Date())}.*powered by 511NY · 1 more nearby`))).toBeTruthy();
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    fireEvent.press(link.getByTestId(`camera-open-${TUNNEL.id}`));
    expect(open).toHaveBeenCalledWith('https://cams.fixture.test/pages/fixture-link%3Atunnel-1');
  });

  it('filters by the three camera groups', async () => {
    await planningCameras();
    await screen.findByTestId('route-cameras');
    const ids = () => screen.getAllByTestId(/^camera-item-/).map((e) => String(e.props.testID).replace('camera-item-', ''));
    // (Each press remounts the cameras it shows, which ask for their stills: let that land.)
    const pick = (filter: string) => settled(() => fireEvent.press(screen.getByTestId(`camera-filter-${filter}`)));
    await pick('PORT_APPROACH');
    expect(ids()).toEqual([PORT.id]);
    await pick('INTERCHANGE_BOTTLENECK');
    expect(ids()).toEqual([RAMP.id]);
    await pick('HIGHWAY_BRIDGE_TUNNEL');
    expect(ids()).toEqual([BRIDGE.id, TUNNEL.id]);
    await pick('ALL');
    expect(ids()).toEqual(CORRIDOR.map((c) => c.camera.id));
  });

  it('never shows an image without its timestamp; stale and unavailable cameras show a message instead', async () => {
    const gps = fakeGps();
    const { server } = cameraServer();
    const stills: Record<string, Still> = {
      // A broken response: an image with no timestamp. It must not reach the screen.
      [BRIDGE.id]: { ...okStill(BRIDGE.id), timestamp: undefined } as never,
      [RAMP.id]: { status: 'STALE', camera_id: RAMP.id, last_timestamp: new Date(Date.now() - 3_600_000).toISOString(), message: 'The newest image from this camera is out of date, so it is not shown.' },
      [PORT.id]: { status: 'UNAVAILABLE', camera_id: PORT.id, message: 'No current image from this camera right now.', retry_after_s: 30 },
    };
    server.cameraStill.mockImplementation(async (id: string) => stills[id]!);
    render(<App locationSource={gps.source} api={server.api} store={memoryStore()} />);
    await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
    await gps.park(0, 0);
    longPress(0.01, 0.01);
    const find = await screen.findByTestId('find-route');
    await settled(() => fireEvent.press(find));
    const show = await screen.findByTestId('plan-show-cameras');
    await settled(() => fireEvent.press(show));
    await screen.findByTestId(`camera-message-${BRIDGE.id}`);
    await screen.findByTestId(`camera-message-${RAMP.id}`);
    await screen.findByTestId(`camera-message-${PORT.id}`);
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    expect(screen.getByText('The newest image from this camera is out of date, so it is not shown.')).toBeTruthy();
    expect(screen.getByText('No current image from this camera right now.')).toBeTruthy();
  });
});

describe('the parked-only gate (Phase 8 acceptance)', () => {
  it('during an active navigation session, moving replaces every camera surface with the navigation UI', async () => {
    const { gps, server } = await planningCameras({ refreshMs: 1_000 });
    await waitFor(() => expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(EMBEDDED.length));
    // Start while parked (say, in the terminal queue): cameras ahead stay browsable.
    await act(async () => {
      fireEvent.press(screen.getByTestId('start-nav'));
    });
    await waitFor(() => screen.getByTestId('maneuver-banner'));
    await settled(() => fireEvent.press(screen.getByTestId('tab-kbyg')));
    await screen.findByTestId('kbyg-cameras');
    await waitFor(() => expect(screen.UNSAFE_queryAllByType(Image).length).toBeGreaterThan(0));

    // The truck pulls away.
    for (let i = 1; i <= 4; i++) await gps.push(0, north(15 * i), 12);
    expect(screen.queryByTestId('screen-KnowBeforeYouGo')).toBeNull();
    expect(screen.queryByTestId('route-cameras')).toBeNull();
    expect(screen.queryAllByTestId(/^camera-/)).toHaveLength(0);
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    expect(screen.queryByTestId('tab-kbyg')).toBeNull(); // no way back to cameras while moving
    expect(screen.queryByTestId('tab-plan')).toBeNull();
    expect(screen.getByTestId('maneuver-banner')).toBeTruthy(); // the navigation UI instead

    // ...and nothing camera-related is requested while moving (stills were due every second).
    const before = { stills: server.cameraStill.mock.calls.length, corridor: server.cameraCorridor.mock.calls.length };
    await sleep(1_600);
    expect({ stills: server.cameraStill.mock.calls.length, corridor: server.cameraCorridor.mock.calls.length }).toEqual(before);
  });

  it('in planning, a phone that is moving keeps cameras locked and fetches nothing, until it is parked', async () => {
    const { gps, server } = await planningCameras({ moving: true });
    expect(screen.getByTestId('locked-cameras')).toHaveTextContent(LOCK_NOTICE.cameras);
    await sleep(300);
    expect(server.cameraCorridor).not.toHaveBeenCalled();
    expect(server.cameraStill).not.toHaveBeenCalled();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    await settled(() => gps.park(0, 0));
    await screen.findByTestId('route-cameras');
    expect(server.cameraCorridor).toHaveBeenCalledTimes(1);
  });

  it('a still is asked for again only at the server’s next_refresh_at, only while on screen, and never while moving', async () => {
    const gps = fakeGps();
    const server = fakeApi();
    const asked: number[] = [];
    const due: number[] = [];
    server.cameraStill.mockImplementation(async (id: string) => {
      asked.push(Date.now());
      due.push(Date.now() + 1_200);
      return okStill(id, { next_refresh_at: new Date(due[due.length - 1]!).toISOString() });
    });
    render(
      <ApiProvider api={server.api}>
        <LocationProvider source={gps.source}>
          <CameraStill camera={BRIDGE} />
        </LocationProvider>
      </ApiProvider>,
    );
    await sleep(0); // location permission granted, GPS listening
    expect(screen.getByTestId('locked-cameras')).toBeTruthy(); // no confirmed PARKED yet → locked
    expect(server.cameraStill).not.toHaveBeenCalled();
    await settled(() => gps.park());
    await screen.findByTestId(`camera-image-${BRIDGE.id}`);
    await waitFor(() => expect(asked).toHaveLength(2), { timeout: 3_000 });
    expect(asked[1]!).toBeGreaterThanOrEqual(due[0]! - 5); // not before the server said a new image could exist

    await gps.push(0, 0, 12); // the truck moves
    expect(screen.queryByTestId(`camera-image-${BRIDGE.id}`)).toBeNull();
    expect(screen.getByTestId('locked-cameras')).toBeTruthy();
    const n = asked.length;
    await sleep(2_000);
    expect(asked).toHaveLength(n);
  });
});

// Which modules use the gate (and that none decides "parked" itself) is checked on the source
// tree by the repo scaffold suite: test/scaffold.test.ts, "one parked-only gate".
describe('one shared safety/parkedGate module (not four implementations)', () => {
  it('the rule: only PARKED opens a surface, "unknown" fails closed, and an active session that is not parked is navigation only', () => {
    for (const s of PARKED_SURFACES) {
      expect(parkedGate(s, 'parked')).toEqual({ open: true, surface: s });
      expect(parkedGate(s, 'moving')).toEqual({ open: false, surface: s, reason: 'moving', notice: LOCK_NOTICE[s] });
      expect(parkedGate(s, 'unknown')).toEqual({ open: false, surface: s, reason: 'not-confirmed-parked', notice: LOCK_NOTICE[s] });
    }
    expect(navigationOnly('moving', true)).toBe(true);
    expect(navigationOnly('unknown', true)).toBe(true);
    expect(navigationOnly('parked', true)).toBe(false);
    // Planning while moving isn't navigation-only, but every gated surface above is still locked.
    expect(navigationOnly('moving', false)).toBe(false);
  });
});
