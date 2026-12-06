import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { haversineM, type Freshness, type NavigationTarget } from '@drayvision/shared';
import App from '../src/App';
import { fakeApi, memoryStore } from './fakeApi';
import { ENTRANCE, linkCamera, noWaitData, profile, SHARING, terminalDetail, terminalSummary, waitEstimate } from './fixtures';
import { fakeGps } from './harness';

/** Phase 11 acceptance (app side): the NY/NJ port pilot. */

const settled = (fn: () => unknown) =>
  act(async () => {
    await fn();
  });

/** The zone is 2 km around the move's gate (the terminal's verified entrance, ENTRANCE). */
const IN_ZONE = { lng: -74.15, lat: 40.675 }; // ~560 m south of the gate
const OUTSIDE = { lng: -74.15, lat: 40.7 }; // ~2.2 km north of it
const EMPTIES = { lng: -74.153, lat: 40.6805 };

const STALE: Freshness = {
  state: 'STALE',
  last_verified_at: '2026-06-01T00:00:00.000Z',
  source: 'Fixture terminal’s published gate page',
  source_url: null,
  message: 'Terminal info last verified 2026-06-01 (158 days ago) — it may be out of date. Check the terminal’s own notices before you go.',
};

async function bootPort(opts: { before?: (server: ReturnType<typeof fakeApi>) => Promise<void> } = {}) {
  const gps = fakeGps(true);
  const server = fakeApi([profile()]);
  await opts.before?.(server);
  render(<App locationSource={gps.source} api={server.api} store={memoryStore({ 'drayvision.tolls.consent.v1': 'granted' })} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  await gps.park(0, 0);
  fireEvent.press(screen.getByTestId('tab-port'));
  await waitFor(() => screen.getByTestId('terminal-fac-1'));
  return { gps, server };
}

/** Reload the terminal list (leave the segment and come back). */
async function reloadDirectory() {
  fireEvent.press(screen.getByTestId('port-segment-map'));
  await settled(() => fireEvent.press(screen.getByTestId('port-segment-terminals')));
  await waitFor(() => screen.getByTestId('port-directory'));
}

async function openTerminal(id = 'fac-1') {
  await settled(() => fireEvent.press(screen.getByTestId(`terminal-${id}`)));
  await waitFor(() => screen.getByTestId('terminal-detail'));
}

async function chooseMove(moveId: string) {
  await settled(() => fireEvent.press(screen.getByTestId(`move-${moveId}`)));
  await waitFor(() => screen.getByTestId(`kbyg-move-${moveId}`));
}

async function startNavigation() {
  const start = await screen.findByTestId('kbyg-start');
  await waitFor(() => expect(start).not.toBeDisabled());
  await settled(() => fireEvent.press(start));
  await waitFor(() => screen.getByTestId('maneuver-banner'));
}

const movesTo = async (gps: ReturnType<typeof fakeGps>, n = 5) => {
  for (let i = 0; i < n; i++) await gps.push(0.0001 * i, 0, 10);
};

describe('Phase 11 acceptance — move flow: terminal + move → Know Before You Go → the move’s verified gate', () => {
  it('choosing a move opens Know Before You Go pre-filled for it; the route and navigation target that move’s verified entrance', async () => {
    const { server } = await bootPort();
    const base = terminalDetail();
    const emptiesGate: NavigationTarget = {
      kind: 'VERIFIED_ENTRANCE',
      coords: EMPTIES,
      entrance_id: 'fac-1-empties',
      street: 'Empty Lane',
      message: 'Navigation targets the verified truck entrance on Empty Lane, not the street address.',
    };
    server.port.setDetail({ ...base, move_targets: base.move_targets.map((m) => (m.move_id === 'empty-return' ? { ...m, target: emptiesGate } : m)) });

    await openTerminal();
    await chooseMove('empty-return');
    expect(screen.getByTestId('screen-KnowBeforeYouGo')).toBeTruthy();
    expect(server.facilityPreview).toHaveBeenCalledWith('fac-1', { moveId: 'empty-return' });
    expect(screen.getByTestId('entrance-target-message')).toHaveTextContent('Navigation targets the verified truck entrance on Empty Lane, not the street address.');

    // Pre-filled for the move: what it is, the gate wait (with its confidence and basis), gate hours.
    expect(within(screen.getByTestId('kbyg-move-empty-return')).getByText('Empty return')).toBeTruthy();
    expect(screen.getByTestId('kbyg-wait-headline')).toHaveTextContent('About 30 min wait (30–50) · Low confidence');
    expect(screen.getByTestId('kbyg-wait-basis')).toHaveTextContent('Only 2 driver reports in the last 2 h', { exact: false });
    expect(screen.getByTestId('kbyg-gate-hours')).toHaveTextContent('Mon–Fri 06:00–18:00', { exact: false });
    expect(screen.getByTestId('kbyg-gate-hours')).toHaveTextContent('Sat 07:00–12:00 · Empty returns only', { exact: false });

    // The trip is planned (Phase 4 + 5, tolls Phase 6) to the move's gate, and Start navigates there.
    await waitFor(() => expect(server.route).toHaveBeenCalled());
    const req = server.route.mock.calls.at(-1)![0];
    expect(req.destination_coords).toEqual(EMPTIES);
    expect(req.include_tolls).toBe(true);
    await startNavigation();
  });

  it('the import pickup shows its published process; with no gate of its own it targets the terminal’s verified entrance', async () => {
    const { server } = await bootPort();
    await openTerminal();
    expect(within(screen.getByTestId('move-import-pickup')).getByText('Appointment required')).toBeTruthy();
    await chooseMove('import-pickup');
    expect(screen.getByTestId('kbyg-move-import-pickup')).toHaveTextContent('Have the container number and pickup number ready at the gate.', { exact: false });
    await waitFor(() => expect(server.route).toHaveBeenCalled());
    expect(server.route.mock.calls.at(-1)![0].destination_coords).toEqual(ENTRANCE);
  });

  it('a move whose own gate isn’t verified says so, and navigation targets the terminal’s verified entrance', async () => {
    const { server } = await bootPort();
    const base = terminalDetail();
    const note = 'The empty return gate isn’t verified yet, so navigation targets the terminal’s verified truck entrance on Corbin St. Follow the terminal’s signs from there.';
    server.port.setDetail({ ...base, move_targets: base.move_targets.map((m) => (m.move_id === 'empty-return' ? { ...m, note } : m)) });
    await openTerminal();
    await chooseMove('empty-return');
    expect(screen.getByTestId('kbyg-target-note')).toHaveTextContent(note);
    await waitFor(() => expect(server.route).toHaveBeenCalled());
    expect(server.route.mock.calls.at(-1)![0].destination_coords).toEqual(ENTRANCE);
  });
});

describe('Phase 11 acceptance — confidence: a wait is never a bare number', () => {
  it('few observations read as LOW confidence with their basis; ample fresh ones read as HIGH', async () => {
    const { server } = await bootPort();
    expect(screen.getByTestId('terminal-wait-fac-1-headline')).toHaveTextContent('About 30 min wait (30–50) · Low confidence');
    expect(screen.getByTestId('terminal-wait-fac-1-basis')).toHaveTextContent('Only 2 driver reports in the last 2 h, newest 45 min ago — too few for a confident estimate, low confidence.');

    server.port.setDetail(terminalDetail({ wait: waitEstimate('HIGH') }));
    await reloadDirectory();
    expect(screen.getByTestId('terminal-wait-fac-1-headline')).toHaveTextContent('About 35 min wait (30–45) · High confidence');
    await openTerminal();
    expect(screen.getByTestId('terminal-wait-headline')).toHaveTextContent('About 35 min wait (30–45) · High confidence');
    expect(screen.getByTestId('terminal-wait-headline')).not.toHaveTextContent('Low confidence', { exact: false });
    expect(screen.getByTestId('terminal-wait-basis')).toHaveTextContent('From 12 DrayVision trips in the last 2 h, newest 5 min ago.');
  });

  it('every wait on screen that shows minutes also shows its confidence and basis; no data says so', async () => {
    const { server } = await bootPort();
    server.port.setTerminals([
      terminalSummary({ facility_id: 't-low', name: 'Low Terminal', wait: waitEstimate('LOW', { facility_id: 't-low' }) }),
      terminalSummary({ facility_id: 't-med', name: 'Medium Terminal', wait: waitEstimate('MEDIUM', { facility_id: 't-med', basis_text: 'From 4 driver gate times in the last 2 h, newest 12 min ago.' }) }),
      terminalSummary({ facility_id: 't-high', name: 'High Terminal', wait: waitEstimate('HIGH', { facility_id: 't-high' }) }),
      terminalSummary({ facility_id: 't-none', name: 'Quiet Terminal', wait: { ...noWaitData, facility_id: 't-none' } }),
    ]);
    await reloadDirectory();
    for (const id of ['t-low', 't-med', 't-high']) {
      const headline = screen.getByTestId(`terminal-wait-${id}-headline`);
      expect(headline).toHaveTextContent(/\d+ min wait .* · (High|Medium|Low) confidence$/);
      expect(screen.getByTestId(`terminal-wait-${id}-basis`)).toHaveTextContent(/^(From|Only) \d+ /);
    }
    expect(screen.getByTestId('terminal-wait-t-none-headline')).toHaveTextContent('No data — we won’t guess.');
    expect(screen.queryByTestId('terminal-wait-t-none-basis')).toBeNull();
  });

  it('corrections from drivers on site are shown as part of how the estimate was produced', async () => {
    const { server } = await bootPort();
    server.port.setDetail(
      terminalDetail({ wait: waitEstimate('MEDIUM', { corrections_text: '1 driver on site said the gate is stopped (latest 3 min ago) — the wait may be longer.' }) }),
    );
    await openTerminal();
    expect(screen.getByTestId('terminal-wait-corrections')).toHaveTextContent('1 driver on site said the gate is stopped (latest 3 min ago) — the wait may be longer.');
  });
});

describe('Phase 11 — directory provenance', () => {
  it('stale terminal data is labeled stale in the list, on the terminal and in Know Before You Go', async () => {
    const { server } = await bootPort();
    expect(screen.queryByTestId('terminal-stale-fac-1')).toBeNull();
    server.port.setDetail(terminalDetail({ freshness: STALE }));
    await reloadDirectory();
    expect(screen.getByTestId('terminal-stale-fac-1')).toHaveTextContent(STALE.message);
    await openTerminal();
    expect(screen.getByTestId('terminal-stale')).toHaveTextContent(STALE.message);
    await chooseMove('import-pickup');
    expect(screen.getByTestId('kbyg-port-stale')).toHaveTextContent(STALE.message);
  });

  it('current data shows its source and verification date', async () => {
    await bootPort();
    await openTerminal();
    expect(screen.getByTestId('terminal-verified')).toHaveTextContent('Terminal info verified 2026-11-01 from Fixture terminal’s published gate page.');
  });

  it('an empty directory says so (nothing is invented)', async () => {
    const { server } = await bootPort();
    server.port.setTerminals([]);
    await reloadDirectory();
    expect(screen.getByTestId('port-directory-empty')).toHaveTextContent('No terminals in the DrayVision port directory yet', { exact: false });
  });

  it('the terminal’s own status page is a link out (parked), never embedded', async () => {
    const { gps } = await bootPort();
    await openTerminal();
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    fireEvent.press(screen.getByTestId('terminal-status-link'));
    expect(open).toHaveBeenCalledWith('https://status.fixture.test/fac-1');
    open.mockRestore();
    await movesTo(gps);
    expect(screen.queryByTestId('terminal-status-link')).toBeNull();
  });

  it('port-approach cameras near the terminal are listed by distance, parked only', async () => {
    const { server, gps } = await bootPort();
    server.port.setDetail(terminalDetail({ cameras: [{ camera: linkCamera('cam-port-1', { name: 'Port St at Corbin St' }), distance_m: 850 }] }));
    await openTerminal();
    expect(screen.getByTestId('camera-item-cam-port-1')).toBeTruthy();
    expect(screen.getByText('0.5 mi from the terminal')).toBeTruthy();
    await movesTo(gps);
    expect(screen.queryByTestId('camera-item-cam-port-1')).toBeNull();
    expect(screen.getByTestId('locked-cameras')).toBeTruthy();
  });
});

describe('Phase 11 acceptance — opt-out: a driver who never turned sharing on contributes nothing', () => {
  it('navigating to the terminal and driving through its zone sends no positions and starts no session', async () => {
    const { server, gps } = await bootPort();
    await openTerminal();
    await chooseMove('import-pickup');
    expect(screen.getByTestId('tracking-opt-in')).toBeTruthy(); // offered, off by default
    await startNavigation();
    for (let i = 0; i < 25; i++) await gps.push(IN_ZONE.lng, IN_ZONE.lat + i * 0.0001, 3);
    await settled(() => fireEvent.press(screen.getByTestId('end-trip')));
    expect(server.port.startTracking).not.toHaveBeenCalled();
    expect(server.port.sendTrackingPoints).not.toHaveBeenCalled();
    expect(server.port.stopTracking).not.toHaveBeenCalled();
    expect(server.port.sentPoints).toHaveLength(0);
    expect(screen.queryByTestId('nav-tracking-stop')).toBeNull();
  });
});

describe('Phase 11 — opt-in trip sharing: explicit start, zone only, clear stop', () => {
  it('starts only from the driver’s tap on the disclosure, sends only in-zone positions, and Stop ends it', async () => {
    const { server, gps } = await bootPort();
    await openTerminal();
    await chooseMove('import-pickup');
    const optIn = screen.getByTestId('tracking-opt-in');
    expect(optIn).toHaveTextContent('Only for this trip, and only within 1.2 mi (2 km) of the gate', { exact: false });
    expect(optIn).toHaveTextContent('without your name on it. Other drivers never see your position.', { exact: false });
    expect(optIn).toHaveTextContent('Your positions are deleted within 30 days.', { exact: false });
    expect(server.port.startTracking).not.toHaveBeenCalled();

    await settled(() => fireEvent.press(screen.getByTestId('tracking-start')));
    expect(server.port.startTracking).toHaveBeenCalledWith({ terminal_id: 'fac-1', move_id: 'import-pickup', consent: true });
    expect(screen.getByTestId('tracking-status')).toHaveTextContent('Sharing your gate wait at Port Fixture Terminal', { exact: false });

    // Outside the zone nothing is kept; inside, at most one position per 10 s.
    for (let i = 0; i < 12; i++) await gps.push(OUTSIDE.lng, OUTSIDE.lat, 0);
    for (let i = 0; i < 12; i++) await gps.push(IN_ZONE.lng, IN_ZONE.lat, 0);
    for (let i = 0; i < 12; i++) await gps.push(OUTSIDE.lng, OUTSIDE.lat, 0);
    await settled(() => fireEvent.press(screen.getByTestId('tracking-stop')));
    expect(server.port.stopTracking).toHaveBeenCalledWith('trk-1');
    expect(server.port.sentPoints).toHaveLength(2);
    for (const p of server.port.sentPoints) expect(haversineM(p, ENTRANCE)).toBeLessThanOrEqual(2000);
    expect(screen.queryByTestId('tracking-status')).toBeNull();
    expect(screen.getByTestId('tracking-message')).toHaveTextContent('Stopped. Your wait at the gate (the time only) is now part of the estimate.');

    // After Stop, nothing more leaves the phone.
    const calls = server.port.sendTrackingPoints.mock.calls.length;
    for (let i = 0; i < 25; i++) await gps.push(IN_ZONE.lng, IN_ZONE.lat, 0);
    expect(server.port.sendTrackingPoints.mock.calls.length).toBe(calls);
  });

  it('turning it on is parked only', async () => {
    const { server, gps } = await bootPort();
    await openTerminal();
    await chooseMove('import-pickup');
    await movesTo(gps);
    expect(screen.queryByTestId('tracking-start')).toBeNull();
    expect(screen.getByTestId('tracking-opt-in')).toHaveTextContent('You can turn on gate-wait sharing when you’re parked.');
    expect(server.port.startTracking).not.toHaveBeenCalled();
  });

  it('stopping is one tap on the driving screen, while moving', async () => {
    const { server, gps } = await bootPort();
    await openTerminal();
    await chooseMove('import-pickup');
    await settled(() => fireEvent.press(screen.getByTestId('tracking-start')));
    await startNavigation();
    await movesTo(gps);
    expect(screen.getByTestId('screen-Navigate')).toBeTruthy();
    await settled(() => fireEvent.press(screen.getByTestId('nav-tracking-stop')));
    expect(server.port.stopTracking).toHaveBeenCalledWith('trk-1');
    expect(screen.queryByTestId('nav-tracking-stop')).toBeNull();
  });

  it('it stops on its own when the trip ends', async () => {
    const { server } = await bootPort();
    await openTerminal();
    await chooseMove('import-pickup');
    await settled(() => fireEvent.press(screen.getByTestId('tracking-start')));
    await startNavigation();
    expect(server.port.stopTracking).not.toHaveBeenCalled();
    await settled(() => fireEvent.press(screen.getByTestId('end-trip')));
    await waitFor(() => expect(server.port.stopTracking).toHaveBeenCalledWith('trk-1'));
  });

  it('a session already running (app restarted) is shown with its Stop button', async () => {
    const { server } = await bootPort({
      before: async (s) => {
        await s.api.startTracking({ terminal_id: 'fac-1', move_id: null, consent: true });
      },
    });
    await waitFor(() => screen.getByTestId('tracking-status'));
    await settled(() => fireEvent.press(screen.getByTestId('tracking-stop')));
    expect(server.port.stopTracking).toHaveBeenCalled();
    expect(screen.queryByTestId('tracking-status')).toBeNull();
  });
});

describe('Phase 11 — reports from the gate (parked only)', () => {
  it('arrived / cleared / a wait / a correction are sent as PARKED and the outcome is shown', async () => {
    const { server } = await bootPort();
    await openTerminal();
    await settled(() => fireEvent.press(screen.getByTestId('gate-arrived')));
    expect(server.port.gateEvent).toHaveBeenLastCalledWith('fac-1', { kind: 'ARRIVED_AT_GATE', vehicle_state: 'PARKED' });
    expect(screen.getByTestId('port-report-outcome')).toHaveTextContent('Arrival noted.', { exact: false });
    await settled(() => fireEvent.press(screen.getByTestId('gate-cleared')));
    expect(server.port.gateEvent).toHaveBeenLastCalledWith('fac-1', { kind: 'CLEARED_GATE', vehicle_state: 'PARKED' });
    await settled(() => fireEvent.press(screen.getByTestId('wait-report-45')));
    expect(server.port.waitReport).toHaveBeenCalledWith('fac-1', { wait_minutes: 45, vehicle_state: 'PARKED' });

    // A correction comes back as part of the estimate itself.
    server.port.setDetail(terminalDetail({ wait: waitEstimate('LOW', { corrections_text: '1 driver on site said the gate is stopped (latest 0 min ago) — the wait may be longer.' }) }));
    await settled(() => fireEvent.press(screen.getByTestId('correction-STOPPED')));
    expect(server.port.waitCorrection).toHaveBeenCalledWith('fac-1', { kind: 'STOPPED', vehicle_state: 'PARKED' });
    expect(screen.getByTestId('terminal-wait-corrections')).toHaveTextContent('1 driver on site said the gate is stopped', { exact: false });
  });

  it('the report buttons are locked while the truck may be moving', async () => {
    const { server, gps } = await bootPort();
    await openTerminal();
    await movesTo(gps);
    expect(screen.queryByTestId('gate-arrived')).toBeNull();
    expect(screen.getByTestId('locked-uploads')).toBeTruthy();
    expect(server.port.gateEvent).not.toHaveBeenCalled();
  });

  it('with driver data switched off on the server, reports and the opt-in are hidden and say so', async () => {
    const { server } = await bootPort();
    server.port.setSharing({ ...SHARING, enabled: false, message: 'Driver wait reports and trip sharing are switched off for now.' });
    await openTerminal();
    expect(screen.getByTestId('port-reports-disabled')).toHaveTextContent('Driver wait reports and trip sharing are switched off for now.');
    expect(screen.queryByTestId('gate-arrived')).toBeNull();
    await chooseMove('import-pickup');
    expect(screen.getByTestId('tracking-disabled')).toHaveTextContent('Driver wait reports and trip sharing are switched off for now.');
    expect(screen.queryByTestId('tracking-start')).toBeNull();
  });
});
