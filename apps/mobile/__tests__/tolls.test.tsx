import React from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { formatClock } from '../src/navigation/format';
import { tollText } from '../src/components/TollLine';
import { memoryStore } from './fakeApi';
import { estimatedToll, lRoute, response } from './fixtures';
import { boot, planTo } from './harness';

const granted = async () => {
  const store = memoryStore();
  await store.setItem('drayvision.tolls.consent.v1', 'granted');
  return store;
};
const lastRequest = (server: Awaited<ReturnType<typeof boot>>['server']) => server.route.mock.calls.at(-1)![0];

describe('toll estimates are opt-in (provider terms: disclose + let drivers opt out)', () => {
  it('asks first, with the disclosure; until the driver says yes no route request asks for tolls', async () => {
    const { gps, server } = await boot();
    await gps.push(0, 0);
    fireEvent(screen.getByTestId('map-view'), 'longPress', { nativeEvent: { lngLat: [0.01, 0.01], point: [0, 0] } });
    await waitFor(() => screen.getByTestId('toll-consent'));
    expect(screen.getByText(/To estimate tolls, DrayVision sends Tollsmart: planned route \(start, destination and path\)/)).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByTestId('find-route'));
    });
    expect(lastRequest(server)).toMatchObject({ include_tolls: false });
  });

  it('"Not now" keeps tolls off and says so on the route card', async () => {
    const { gps, server } = await boot();
    await gps.push(0, 0);
    fireEvent(screen.getByTestId('map-view'), 'longPress', { nativeEvent: { lngLat: [0.01, 0.01], point: [0, 0] } });
    fireEvent.press(await screen.findByTestId('toll-consent-no'));
    await act(async () => {
      fireEvent.press(screen.getByTestId('find-route'));
    });
    expect(lastRequest(server)).toMatchObject({ include_tolls: false });
    expect((await screen.findByTestId('toll-line')).props.children).toBe('Toll estimates are off');
  });

  it('with consent, the route card shows the toll as an ESTIMATE with its computed-at time', async () => {
    const { gps, server } = await boot({ store: await granted() });
    await planTo(gps);
    expect(lastRequest(server)).toMatchObject({ include_tolls: true });
    const line = (await screen.findByTestId('toll-line')).props.children as string;
    expect(line).toBe(`Tolls ≈ $21.50 (estimate, as of ${formatClock(new Date('2026-11-06T13:00:00.000Z'))}) · E-ZPASS rates`);
    expect(line).not.toMatch(/guarantee/i);
  });

  it('the setting can be turned off on the Trucks tab', async () => {
    const { gps, server } = await boot({ store: await granted() });
    await gps.park();
    fireEvent.press(screen.getByTestId('my-truck-chip'));
    fireEvent.press(await screen.findByTestId('toll-setting-off'));
    fireEvent.press(screen.getByTestId('tab-plan'));
    await planTo(gps);
    expect(lastRequest(server)).toMatchObject({ include_tolls: false });
  });
});

describe('display rules', () => {
  it('provider down / over quota: "Toll estimate unavailable" — and the route can still be started', async () => {
    const { gps, server } = await boot({ store: await granted() });
    server.route.mockImplementationOnce(async () =>
      response({ ...lRoute('r-down'), toll: { status: 'UNAVAILABLE', reason: 'PROVIDER_DOWN', message: 'Toll estimate unavailable: tollsmart did not answer' } }),
    );
    await planTo(gps);
    expect((await screen.findByTestId('toll-line')).props.children).toBe('Toll estimate unavailable');
    expect(screen.getByTestId('start-nav')).toBeTruthy();
  });

  it('Know Before You Go shows the trip toll as an estimate, never a guaranteed charge', async () => {
    const { gps } = await boot({ store: await granted() });
    await planTo(gps);
    await screen.findByTestId('toll-line');
    fireEvent.press(screen.getByTestId('tab-kbyg'));
    expect(screen.getByTestId('kbyg-tolls')).toBeTruthy();
    expect(screen.getByTestId('toll-line').props.children).toMatch(/^Tolls ≈ \$21\.50 \(estimate, as of /);
    expect(screen.getByText(/An estimate, not a guaranteed charge/)).toBeTruthy();
  });

  it('a reused estimate keeps the time it was computed', () => {
    const old = estimatedToll('r', '2026-11-06T09:15:00.000Z');
    expect(tollText(old, 'granted')).toContain(`as of ${formatClock(new Date('2026-11-06T09:15:00.000Z'))}`);
  });
});

describe('cost discipline on the device', () => {
  it('re-opening the same planned trip shows the kept estimate — no new request', async () => {
    const { gps, server } = await boot({ store: await granted() });
    await planTo(gps);
    await screen.findByTestId('toll-line');
    fireEvent.press(screen.getByText('Cancel'));
    await planTo(gps);
    await screen.findByTestId('toll-line');
    expect(server.route).toHaveBeenCalledTimes(1);
  });

  it('a reroute never asks for tolls (navigation needs no fresh toll quote)', async () => {
    const { gps, server } = await boot({ store: await granted() });
    await planTo(gps);
    await act(async () => {
      fireEvent.press(await screen.findByTestId('start-nav'));
    });
    for (let i = 0; i < 6; i++) await gps.push(0.002, 0.003);
    await waitFor(() => expect(server.route).toHaveBeenCalledTimes(2));
    expect(lastRequest(server)).toMatchObject({ reason: 'reroute', include_tolls: false });
  });
});
