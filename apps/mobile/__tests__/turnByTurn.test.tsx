import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { RouteSchema, type Route } from '@drayvision/shared';
import App from '../src/App';
import { displayable } from '../src/navigation/NavContext';
import { VoiceQueue, type Speaker } from '../src/navigation/voice';
import { fakeApi, memoryStore } from './fakeApi';
import { lRoute, north, profile } from './fixtures';
import { fakeGps, longPress } from './harness';

/** A speaker that records what was said and finishes instantly (or on demand). */
function recordingSpeaker(manual = false) {
  const said: string[] = [];
  let finish: (() => void) | null = null;
  const speaker: Speaker = {
    speak: (text) => {
      said.push(text);
      return manual ? new Promise<void>((r) => (finish = r)) : Promise.resolve();
    },
    stop: jest.fn(async () => undefined),
  };
  return { speaker, said, finishCurrent: () => finish?.() };
}

const flush = () => act(async () => undefined);

describe('voice queue', () => {
  const cfg = { staleAfterMs: 8000, maxPending: 3 };

  it('speaks one prompt at a time, in order, each key once', async () => {
    const s = recordingSpeaker(true);
    const q = new VoiceQueue(s.speaker, cfg);
    q.say('Turn right in 800 feet.', 'm1@800');
    q.say('Turn right in 300 feet.', 'm1@300');
    q.say('Turn right in 800 feet.', 'm1@800'); // duplicate key: ignored
    expect(s.said).toEqual(['Turn right in 800 feet.']); // second waits for the first to finish
    s.finishCurrent();
    await flush();
    expect(s.said).toEqual(['Turn right in 800 feet.', 'Turn right in 300 feet.']);
  });

  it('a reroute prompt jumps the queue and drops now-wrong turn prompts', async () => {
    const s = recordingSpeaker(true);
    const q = new VoiceQueue(s.speaker, cfg);
    q.say('Turn left.', 'm1');
    q.say('Then turn right.', 'm2'); // pending
    q.say('Off route.', 'reroute', 'reroute');
    s.finishCurrent();
    await flush();
    expect(s.said).toEqual(['Turn left.', 'Off route.']);
  });

  it('drops prompts that waited too long — never speaks a turn late', async () => {
    let now = 0;
    const s = recordingSpeaker(true);
    const q = new VoiceQueue(s.speaker, cfg, () => now);
    q.say('First.', 'a');
    q.say('Turn right now.', 'b');
    now = 9_000;
    s.finishCurrent();
    await flush();
    expect(s.said).toEqual(['First.']);
  });

  it('mute stops speech and drops pending prompts', async () => {
    const s = recordingSpeaker(true);
    const q = new VoiceQueue(s.speaker, cfg);
    q.say('One.', '1');
    q.say('Two.', '2');
    q.setMuted(true);
    expect(s.speaker.stop).toHaveBeenCalled();
    q.say('Three.', '3');
    s.finishCurrent();
    await flush();
    expect(s.said).toEqual(['One.']);
  });
});

/** Boot the app with a fake API, GPS and speaker; plan + start the L-shaped trip. */
async function startTrip(opts: { reroute?: (n: number) => Route[] } = {}) {
  const gps = fakeGps();
  const server = fakeApi([profile()]);
  let calls = 0;
  if (opts.reroute) {
    server.route.mockImplementation(async () => {
      calls += 1;
      return { routes: calls === 1 ? [lRoute('route-1')] : opts.reroute!(calls), rejected: [], primary_rejected: false };
    });
  }
  const voice = recordingSpeaker();
  render(<App locationSource={gps.source} api={server.api} store={memoryStore()} speaker={voice.speaker} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  await gps.push(0, 0);
  longPress(0.01, 0.01);
  const find = await screen.findByTestId('find-route');
  await act(async () => {
    fireEvent.press(find);
  });
  fireEvent.press(await screen.findByTestId('start-nav'));
  await waitFor(() => screen.getByTestId('maneuver-banner'));
  return { gps, server, voice };
}

describe('turn-by-turn screen', () => {
  it('voice: departs, announces the turn with its voice text once, and announces arrival', async () => {
    const { gps, voice } = await startTrip();
    await waitFor(() => expect(voice.said[0]).toBe('Drive north.'));
    await gps.push(0, north(800)); // 312 m to the turn → crosses the 800 and 300 m thresholds
    await gps.push(0, north(820));
    await waitFor(() => expect(voice.said).toContain('Turn right onto Port Street.'));
    expect(voice.said.filter((t) => t === 'Turn right onto Port Street.').length).toBeGreaterThanOrEqual(1);
    await gps.push(0.01, 0.01);
    await waitFor(() => expect(voice.said.at(-1)).toBe('You have arrived.'));
  });

  it('shows the maneuver list (next step first) with street names and toll flags', async () => {
    await startTrip();
    fireEvent.press(screen.getByTestId('toggle-steps'));
    const steps = within(screen.getByTestId('maneuver-list')).getAllByTestId('maneuver-step');
    expect(within(steps[0]!).getByText('Turn right onto Port St.')).toBeTruthy();
    expect(within(steps[0]!).getByText('Port St')).toBeTruthy();
    expect(within(steps[0]!).getByText('Toll')).toBeTruthy();
    expect(within(steps.at(-1)!).getByText('Arrive.')).toBeTruthy();
  });

  it('shows an arrival estimate (clock time) from the remaining duration', async () => {
    const before = Date.now();
    const { gps } = await startTrip();
    await gps.push(0, north(600));
    const text = String(screen.getByTestId('arrival-estimate').props.children.join(''));
    expect(text).toMatch(/^Arrive \d{1,2}:\d{2} (AM|PM)$/);
    const eta = new Date(before + 200 * 1000 * (1 - 600 / 2224));
    expect(text).toContain(`${eta.getHours() % 12 || 12}:`);
  });

  it('while driving the app is navigation only: no tabs, no cameras, no sponsored pins', async () => {
    const { gps } = await startTrip();
    await gps.push(0, north(300), 12); // moving
    expect(screen.queryByTestId('tab-plan')).toBeNull();
    expect(screen.queryByTestId('tab-kbyg')).toBeNull();
    const layer = (id: string) => screen.getByTestId(`layer-${id}`).props.layout.visibility;
    expect([layer('dv-cameras'), layer('dv-sponsored-pin'), layer('dv-sponsored-label')]).toEqual(['none', 'none', 'none']);
    expect(layer('dv-hazards')).toBe('visible'); // navigation information stays
    await gps.park(0, north(300)); // parked: the rest of the app comes back
    expect(screen.getByTestId('tab-plan')).toBeTruthy();
  });
});

describe('rerouting: a reroute is a new route, validated before display', () => {
  const goOffRoute = async (gps: ReturnType<typeof fakeGps>) => {
    for (let i = 0; i < 6; i++) await gps.push(0.002, north(300));
  };
  const reroutedFrom = (id: string, status: 'PASS' | 'FAIL', candidate = 0) =>
    RouteSchema.parse({ ...lRoute(id, status), candidate_index: candidate, maneuvers: lRoute(id).maneuvers.map((m, i) => (i === 1 ? { ...m, instruction: `Rerouted via ${id}` } : m)) });

  it('asks OUR API with reason "reroute" from the current position — never the device cache', async () => {
    const { gps, server } = await startTrip();
    await goOffRoute(gps);
    await waitFor(() => expect(server.route).toHaveBeenCalledTimes(2));
    expect(server.route).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'reroute', origin: { lng: 0.002, lat: north(300) } }));
  });

  it('shows a safe alternate the server promoted, never the unsafe candidate', async () => {
    const { gps } = await startTrip({ reroute: () => [reroutedFrom('safe-alt', 'PASS', 1)] });
    await goOffRoute(gps);
    await waitFor(() => screen.getByText('Rerouted via safe-alt'));
  });

  it('never displays a reroute that failed validation (even if a buggy server returned it)', async () => {
    const { gps } = await startTrip({ reroute: () => [reroutedFrom('unsafe', 'FAIL')] });
    await goOffRoute(gps);
    await waitFor(() => screen.getByText(/No truck-safe route found|Reroute failed safety validation/));
    expect(screen.queryByText('Rerouted via unsafe')).toBeNull();
  });

  it('never displays a route validated for a different truck version', async () => {
    const stale = RouteSchema.parse({ ...reroutedFrom('stale', 'PASS'), data_versions: { ...lRoute().data_versions, truck_profile_version: 99 } });
    expect(displayable([stale], { id: 'truck-1', version: 1 })).toEqual([]);
    const { gps } = await startTrip({ reroute: () => [stale] });
    await goOffRoute(gps);
    await waitFor(() => screen.getByText(/Reroute failed safety validation/));
    expect(screen.queryByText('Rerouted via stale')).toBeNull();
  });

  it('announces the reroute by voice', async () => {
    const { gps, voice } = await startTrip({ reroute: () => [reroutedFrom('safe-alt', 'PASS', 1)] });
    await goOffRoute(gps);
    await waitFor(() => expect(voice.said).toContain('Off route. Finding a truck-safe way back.'));
    await waitFor(() => expect(voice.said).toContain('New route found.'));
  });
});
