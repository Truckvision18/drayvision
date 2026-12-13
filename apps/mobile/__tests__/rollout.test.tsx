import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { RouteSchema, type Route } from '@drayvision/shared';
import App from '../src/App';
import { canGuide, DETOUR_PLANNING_ONLY_MESSAGE, GUIDANCE_ENDED_SPOKEN, GUIDANCE_WITHDRAWN_SPOKEN, navReducer, type NavState } from '../src/navigation/navState';
import type { Speaker } from '../src/navigation/voice';
import { fakeApi, memoryStore } from './fakeApi';
import { lRoute, north, planningOnly, profile, response } from './fixtures';
import { expandSheet, fakeGps, inSheet, longPress } from './harness';

/**
 * Phase 14: the app gives turn-by-turn guidance only on a route the server cleared for it. A
 * planning-only route (outside the verified corridors in the closed beta, or touched by a safety
 * pull-back) is still planned, previewed and explained — GO just isn't offered.
 */
const DEST = { lng: 0.01, lat: 0.01 };
const previewing = (...routes: Route[]): NavState => ({ phase: 'previewing', destination: DEST, routes, selected: 0 });
const navigating = (route: Route): NavState => ({ phase: 'navigating', destination: DEST, route, progress: null, lastAnnouncement: null, offer: null });

describe('the reducer never starts or continues guidance on a planning-only route', () => {
  it('START: a cleared route starts; a planning-only one stays in preview', () => {
    expect(navReducer(previewing(lRoute('ok')), { type: 'START' }).phase).toBe('navigating');
    const s = previewing(planningOnly(lRoute('beta')));
    expect(navReducer(s, { type: 'START' })).toBe(s);
  });

  it('a route parsed without a decision (an old cache) is planning-only', () => {
    const { guidance: _drop, ...noDecision } = lRoute('old');
    const parsed = RouteSchema.parse(noDecision);
    expect(canGuide(parsed)).toBe(false);
    expect(navReducer(previewing(parsed), { type: 'START' }).phase).toBe('previewing');
  });

  it('REROUTED: guidance continues on the first cleared safe route; planning-only only → guidance ends, the route stays for planning', () => {
    const rerouting: NavState = { phase: 'rerouting', destination: DEST, route: lRoute('route-1') };
    const out = navReducer(rerouting, { type: 'REROUTED', routes: [planningOnly(lRoute('primary')), lRoute('cleared-alt')] });
    expect(out).toMatchObject({ phase: 'navigating', route: { route_id: 'cleared-alt' } });
    const ended = navReducer(rerouting, { type: 'REROUTED', routes: [planningOnly(lRoute('primary'), 'SAFETY_PULLBACK')] });
    expect(ended).toMatchObject({ phase: 'previewing', routes: [{ route_id: 'primary' }] });
    expect(navReducer(rerouting, { type: 'REROUTED', routes: [] })).toMatchObject({ phase: 'no-safe-route', during: 'reroute' });
  });

  it('GUIDANCE_WITHDRAWN (a pull-back reaching the trip): guidance ends, the route stays with the server’s reason; it never turns guidance on', () => {
    const pulled = planningOnly(lRoute('route-1'), 'SAFETY_PULLBACK').guidance;
    const out = navReducer(navigating(lRoute('route-1')), { type: 'GUIDANCE_WITHDRAWN', guidance: pulled });
    expect(out).toMatchObject({ phase: 'previewing', selected: 0, routes: [{ route_id: 'route-1', guidance: pulled }] });
    expect(canGuide((out as Extract<NavState, { phase: 'previewing' }>).routes[0]!)).toBe(false);
    const still = navigating(lRoute('route-1'));
    expect(navReducer(still, { type: 'GUIDANCE_WITHDRAWN', guidance: { mode: 'TURN_BY_TURN' } })).toBe(still);
    const preview = previewing(planningOnly(lRoute('beta')));
    expect(navReducer(preview, { type: 'GUIDANCE_WITHDRAWN', guidance: pulled })).toBe(preview);
  });

  it('a detour that is not cleared for turn-by-turn is never offered', () => {
    const avoiding = { id: 'inc-1', location: { lng: 5, lat: 5 } } as never;
    const searching: NavState = { ...navigating(lRoute('route-1')), offer: { status: 'searching', avoiding } } as NavState;
    const out = navReducer(searching, { type: 'OFFER_READY', route: planningOnly(lRoute('detour')), clearanceM: 50 });
    expect(out).toMatchObject({ offer: { status: 'none', message: DETOUR_PLANNING_ONLY_MESSAGE } });
  });
});

function recordingSpeaker() {
  const said: string[] = [];
  const speaker: Speaker = { speak: async (t) => void said.push(t), stop: jest.fn(async () => undefined) };
  return { speaker, said };
}

async function bootWith(routes: (n: number) => Route[]) {
  const gps = fakeGps();
  const server = fakeApi([profile()]);
  let calls = 0;
  server.route.mockImplementation(async () => {
    calls += 1;
    return response(...routes(calls));
  });
  const voice = recordingSpeaker();
  render(<App locationSource={gps.source} api={server.api} store={memoryStore()} speaker={voice.speaker} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  await gps.push(0, 0);
  longPress(DEST.lng, DEST.lat);
  const find = await screen.findByTestId('find-route');
  await act(async () => {
    fireEvent.press(find);
  });
  return { gps, server, voice };
}

describe('the phone shell on a planning-only route', () => {
  it('GO says "Plan only" and does nothing; the reason is on screen in the server’s words; no first-turn banner', async () => {
    await bootWith(() => [planningOnly(lRoute('beta'))]);
    const go = await screen.findByTestId('go-unavailable');
    expect(go).toHaveTextContent('Plan only');
    expect(go.props.accessibilityLabel).toMatch(/^Go is not available: planning only\. Turn-by-turn isn’t available on this route during the closed beta/);
    expect(screen.queryByTestId('start-nav')).toBeNull();
    fireEvent.press(go);
    expect(screen.queryByTestId('maneuver-banner')).toBeNull();
    expect(screen.queryByTestId('turn-banner')).toBeNull();

    expandSheet('half');
    const notice = inSheet().getByTestId('planning-only');
    expect(notice).toHaveTextContent(/Planning only — no turn-by-turn/);
    expect(notice).toHaveTextContent(/it leaves the corridors we’ve verified/);
    expect(within(inSheet().getByTestId('route-card-beta')).getByTestId('route-planning-only')).toHaveTextContent('Planning only — no turn-by-turn');
    // Planning still works: the trip numbers are all there.
    expect(inSheet().getByTestId('stat-arrive')).toBeTruthy();
  });

  it('a cleared route has GO, the first-turn banner and no planning-only notice', async () => {
    await bootWith(() => [lRoute('cleared')]);
    expect(await screen.findByTestId('start-nav')).toBeTruthy();
    expect(screen.getByTestId('turn-banner')).toBeTruthy();
    expandSheet('half');
    expect(inSheet().queryByTestId('planning-only')).toBeNull();
    expect(inSheet().queryByTestId('route-planning-only')).toBeNull();
  });

  it('Know Before You Go: Start is disabled with the reason above it', async () => {
    await bootWith(() => [planningOnly(lRoute('beta'), 'SAFETY_PULLBACK')]);
    await screen.findByTestId('go-unavailable');
    await act(async () => {
      fireEvent.press(screen.getByTestId('tab-kbyg'));
    });
    const start = await screen.findByTestId('kbyg-start');
    expect(start.props.accessibilityState).toMatchObject({ disabled: true });
    expect(screen.getByTestId('kbyg-planning-only')).toHaveTextContent(/paused on part of this route while a safety report is checked/);
  });

  it('a pull-back that lands after the route was planned reaches the trip at its first poll: guidance ends out loud', async () => {
    const { server, voice } = await bootWith(() => [lRoute('route-1')]);
    const pulled = planningOnly(lRoute('route-1'), 'SAFETY_PULLBACK').guidance;
    server.trafficCorridor.mockImplementation(async () => ({ on_route: [], speeds: [], feeds: [], disclaimer: 'x', as_of: '2026-12-13T12:00:00.000Z', guidance: pulled }));
    fireEvent.press(await screen.findByTestId('start-nav'));
    await waitFor(() => expect(voice.said).toContain(GUIDANCE_WITHDRAWN_SPOKEN));
    expect(server.trafficCorridor).toHaveBeenCalledWith(lRoute('route-1').geometry, 0, false);
    await waitFor(() => expect(screen.queryByTestId('maneuver-banner')).toBeNull());
    expect(screen.getByTestId('go-unavailable')).toHaveTextContent('Plan only');
    expandSheet('half');
    expect(inSheet().getByTestId('planning-only')).toHaveTextContent(/paused on part of this route while a safety report is checked/);
  });

  it('a poll that says the route ahead is still cleared changes nothing', async () => {
    const { server, voice } = await bootWith(() => [lRoute('route-1')]);
    server.trafficCorridor.mockImplementation(async () => ({ on_route: [], speeds: [], feeds: [], disclaimer: 'x', as_of: '2026-12-13T12:00:00.000Z', guidance: { mode: 'TURN_BY_TURN' } }));
    fireEvent.press(await screen.findByTestId('start-nav'));
    await waitFor(() => expect(server.trafficCorridor).toHaveBeenCalled());
    await waitFor(() => screen.getByTestId('maneuver-banner'));
    expect(voice.said).not.toContain(GUIDANCE_WITHDRAWN_SPOKEN);
  });

  it('mid-trip, a reroute that comes back planning-only ends guidance out loud, never silently', async () => {
    const { gps, voice } = await bootWith((n) => (n === 1 ? [lRoute('route-1')] : [planningOnly(lRoute('pulled-back'), 'SAFETY_PULLBACK')]));
    fireEvent.press(await screen.findByTestId('start-nav'));
    await waitFor(() => screen.getByTestId('maneuver-banner'));
    for (let i = 0; i < 6; i++) await gps.push(0.002, north(300)); // off route
    await waitFor(() => expect(voice.said).toContain(GUIDANCE_ENDED_SPOKEN));
    await waitFor(() => expect(screen.queryByTestId('maneuver-banner')).toBeNull());
    expect(screen.getByTestId('go-unavailable')).toHaveTextContent('Plan only');
  });
});
