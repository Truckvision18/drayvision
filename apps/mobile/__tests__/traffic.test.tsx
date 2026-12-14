import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { RouteSchema, TRAFFIC_DISCLAIMER, type RouteRequest, type RouteResponse, type TrafficOnRoute } from '@drayvision/shared';
import App from '../src/App';
import { formatClock } from '../src/navigation/format';
import type { Speaker } from '../src/navigation/voice';
import { fakeApi, memoryStore, trafficItem } from './fakeApi';
import { lRoute, profile, refusal, response } from './fixtures';
import { fakeGps, longPress } from './harness';

/** A speaker that records what was said. */
function recordingSpeaker() {
  const said: string[] = [];
  const speaker: Speaker = { speak: async (text) => void said.push(text), stop: jest.fn(async () => undefined) };
  return { speaker, said };
}

// The L-route runs (0,0) → (0,0.01) → (0.01,0.01); the crash sits ~556 m up its first leg.
const crash = trafficItem({ id: 'ny511:crash-1', location: { lng: 0, lat: 0.005 } });
const severeAhead: TrafficOnRoute = { item: crash, distance_along_route_m: 556, severe: true };
const minorAhead: TrafficOnRoute = { item: trafficItem({ id: 'ny511:minor-1', severity: 'MINOR', blocking: false, lanes: '1 right lane' }), distance_along_route_m: 556, severe: false };
const reported = `reported ${formatClock(new Date(crash.published_at))} · powered by 511NY`;

/** East first, then north: stays ~556 m from the crash on the original route's first leg. */
const AROUND: Array<[number, number]> = [
  [0, 0],
  [0.01, 0],
  [0.01, 0.01],
];

/** A detour the server would return: its own path and instructions, validated for truck-1 v1. */
const detourRoute = (onRoute: TrafficOnRoute[] = [], geometry: Array<[number, number]> = AROUND) =>
  RouteSchema.parse({
    ...lRoute('detour-1'),
    geometry,
    maneuvers: lRoute('detour-1').maneuvers.map((m, i) => (i === 1 ? { ...m, instruction: 'Turn left onto Detour Ave.' } : m)),
    duration_s: 320,
    traffic_on_route: onRoute,
  });

async function startTrip(opts: { corridor?: TrafficOnRoute[]; initial?: RouteResponse; detour?: (req: RouteRequest) => RouteResponse } = {}) {
  const gps = fakeGps();
  const server = fakeApi([profile()]);
  server.trafficCorridor.mockImplementation(async () => ({ on_route: opts.corridor ?? [], speeds: [], feeds: [], disclaimer: TRAFFIC_DISCLAIMER, as_of: '2026-11-06T13:00:00.000Z' }));
  let calls = 0;
  server.route.mockImplementation(async (req: RouteRequest) => {
    calls += 1;
    if (calls === 1) return opts.initial ?? response(lRoute('route-1'));
    return opts.detour ? opts.detour(req) : response(detourRoute());
  });
  const voice = recordingSpeaker();
  render(<App locationSource={gps.source} api={server.api} store={memoryStore()} speaker={voice.speaker} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await gps.push(0, 0);
  longPress(0.01, 0.01);
  const find = await screen.findByTestId('find-route');
  await act(async () => {
    fireEvent.press(find);
  });
  return { gps, server, voice };
}

async function drive(opts: Parameters<typeof startTrip>[0] = {}) {
  const t = await startTrip(opts);
  await act(async () => {
    fireEvent.press(await screen.findByTestId('start-nav'));
  });
  await waitFor(() => screen.getByTestId('maneuver-banner'));
  return t;
}

describe('planning view: traffic along each route, with source time and the agencies’ disclaimer', () => {
  it('lists the items on the route card and shows the disclaimer', async () => {
    await startTrip({ initial: response(RouteSchema.parse({ ...lRoute('route-1'), traffic_on_route: [severeAhead, minorAhead] })) });
    const lines = await screen.findAllByTestId('route-traffic');
    expect(lines).toHaveLength(2);
    expect(lines[0]!.props.children.join('')).toBe(`⚠ Incident · I-278 Eastbound · all lanes blocked · ${reported}`);
    expect(screen.getByTestId('traffic-disclaimer').props.children).toBe(TRAFFIC_DISCLAIMER);
  });
});

describe('while driving: only safety-relevant traffic, never a feed to browse', () => {
  it('a severe item ahead → a banner with its source time, announced once by voice', async () => {
    const { server, voice } = await drive({ corridor: [severeAhead] });
    const banner = await screen.findByTestId('traffic-banner');
    expect(banner).toBeTruthy();
    expect(screen.getByText(new RegExp(reported.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeTruthy();
    // The app asked OUR API about the route it is driving (never a 511 source).
    expect(server.trafficCorridor).toHaveBeenCalledWith(lRoute('route-1').geometry, 0, false);
    await waitFor(() => expect(voice.said).toContain('Caution: incident ahead on I-278.'));
    expect(voice.said.filter((s) => s.startsWith('Caution')).length).toBe(1);
  });

  it('a non-severe item ahead is not shown while driving', async () => {
    const { server } = await drive({ corridor: [minorAhead] });
    await waitFor(() => expect(server.trafficCorridor).toHaveBeenCalled());
    expect(screen.queryByTestId('traffic-banner')).toBeNull();
  });
});

describe('a severe incident ahead → a validated reroute OFFER, never a silent change', () => {
  it('asks the server for a NEW route avoiding the item, offers it, and only switches when the driver accepts', async () => {
    const { server } = await drive({ corridor: [severeAhead] });
    await act(async () => {
      fireEvent.press(await screen.findByTestId('find-detour'));
    });
    expect(server.route).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'reroute', avoid_traffic: ['ny511:crash-1'], include_tolls: false }));
    await screen.findByTestId('traffic-offer-ready');
    // Offered, not applied: still driving the original route.
    expect(screen.getByText('Turn right onto Port St.')).toBeTruthy();
    expect(screen.queryByText('Turn left onto Detour Ave.')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByTestId('offer-accept'));
    });
    await screen.findByText('Turn left onto Detour Ave.');
    expect(screen.queryByTestId('traffic-offer-ready')).toBeNull();
  });

  it('"Keep route" leaves the route as it was', async () => {
    await drive({ corridor: [severeAhead] });
    await act(async () => {
      fireEvent.press(await screen.findByTestId('find-detour'));
    });
    fireEvent.press(await screen.findByTestId('offer-keep'));
    expect(screen.getByText('Turn right onto Port St.')).toBeTruthy();
    expect(screen.queryByTestId('traffic-offer-ready')).toBeNull();
  });

  it('when the safety layer finds no verified detour, the driver is told — and keeps their route', async () => {
    await drive({ corridor: [severeAhead], detour: () => refusal() });
    await act(async () => {
      fireEvent.press(await screen.findByTestId('find-detour'));
    });
    await screen.findByTestId('traffic-offer-none');
    expect(screen.getByText(/No verified safe way around it was found/)).toBeTruthy();
    expect(screen.getByText('Turn right onto Port St.')).toBeTruthy();
  });

  it('a "detour" through the same spot is never offered, even if the item came back under a new id', async () => {
    // Same path as the current route; the server lists nothing on it (the agency re-published the crash).
    await drive({ corridor: [severeAhead], detour: () => response(detourRoute([], lRoute('x').geometry as Array<[number, number]>)) });
    await act(async () => {
      fireEvent.press(await screen.findByTestId('find-detour'));
    });
    await screen.findByTestId('traffic-offer-none');
    expect(screen.queryByText('Turn left onto Detour Ave.')).toBeNull();
  });

  it('a "detour" that still passes the item is never offered', async () => {
    await drive({ corridor: [severeAhead], detour: () => response(detourRoute([severeAhead])) });
    await act(async () => {
      fireEvent.press(await screen.findByTestId('find-detour'));
    });
    await screen.findByTestId('traffic-offer-none');
    expect(screen.queryByText('Turn left onto Detour Ave.')).toBeNull();
  });
});
