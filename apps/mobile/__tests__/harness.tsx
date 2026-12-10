import React from 'react';
import { StyleSheet } from 'react-native';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { GeolocationPosition } from '@maplibre/maplibre-react-native';
import type { Metrics } from 'react-native-safe-area-context';
import App from '../src/App';
import type { LocationSource } from '../src/location/LocationContext';
import type { Insets, Size, Snap } from '../src/phone/layout';
import { fakeApi, memoryStore } from './fakeApi';
import { profile } from './fixtures';

/** A controllable GPS: tests push positions through it. Timestamps track real time so nothing goes stale. */
export function fakeGps(granted = true) {
  let listener: ((p: GeolocationPosition) => void) | null = null;
  const source: LocationSource = {
    requestPermissions: async () => granted,
    addListener: (fn) => {
      listener = fn;
    },
    removeListener: () => {
      listener = null;
    },
  };
  let t = Date.now();
  const push = (lng: number, lat: number, speed = 10) =>
    act(() => {
      t += 1000;
      listener?.({ coords: { longitude: lng, latitude: lat, accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null, speed }, timestamp: t });
    });
  /** Sit still long enough for the motion gate to report PARKED. */
  const park = async (lng = 0, lat = 0) => {
    for (let i = 0; i < 12; i++) await push(lng, lat, 0);
  };
  return { source, push, park };
}

export const longPress = (lng: number, lat: number) => fireEvent(screen.getByTestId('map-view'), 'longPress', { nativeEvent: { lngLat: [lng, lat], point: [0, 0] } });

export async function boot(
  opts: { profiles?: ReturnType<typeof profile>[]; granted?: boolean; store?: ReturnType<typeof memoryStore>; device?: { screen: Size; insets: Insets } } = {},
) {
  const gps = fakeGps(opts.granted ?? true);
  const server = fakeApi(opts.profiles ?? [profile()]);
  const store = opts.store ?? memoryStore();
  render(<App locationSource={gps.source} api={server.api} store={store} {...(opts.device ? { initialMetrics: metricsFor(opts.device) } : {})} />);
  await waitFor(() => screen.getByTestId('plan-screen'));
  await waitFor(() => expect(server.api.listProfiles).toHaveBeenCalled());
  return { gps, server, store };
}

export async function planTo(gps: ReturnType<typeof fakeGps>, lng = 0.01, lat = 0.01) {
  await gps.push(0, 0);
  longPress(lng, lat);
  const button = await screen.findByTestId('find-route');
  // Async act: the API reply and the device-cache write both settle inside React's act scope.
  await act(async () => {
    fireEvent.press(button);
  });
}


/** A device's screen + safe-area insets as App's `initialMetrics`. */
export const metricsFor = (d: { screen: Size; insets: Insets }): Metrics => ({ frame: { x: 0, y: 0, ...d.screen }, insets: { ...d.insets } });

/** The sheet's current snap, as VoiceOver reads it ("Peek" / "Half" / "Full"). */
export const sheetSnap = (): Snap => (screen.getByTestId('sheet').props.accessibilityValue.text as string).toLowerCase() as Snap;

/** The sheet's current on-screen height (it is plain layout state, so tests can read it). */
export const sheetHeight = (): number => StyleSheet.flatten(screen.getByTestId('sheet').props.style).height as number;

/** Drag the sheet's handle from y0 to y1 over `ms` milliseconds (finger down, move, lift). */
export function dragHandle(y0: number, y1: number, ms = 300) {
  const h = screen.getByTestId('sheet-handle');
  fireEvent(h, 'responderGrant', { nativeEvent: { pageY: y0, timestamp: 1000 } });
  const steps = 6;
  for (let i = 1; i <= steps; i++) fireEvent(h, 'responderMove', { nativeEvent: { pageY: y0 + ((y1 - y0) * i) / steps, timestamp: 1000 + (ms * i) / steps } });
  fireEvent(h, 'responderRelease', { nativeEvent: { pageY: y1, timestamp: 1000 + ms } });
}

/** Tap the sheet's handle (no movement): peek → half → full → peek. */
export function tapHandle() {
  const h = screen.getByTestId('sheet-handle');
  fireEvent(h, 'responderGrant', { nativeEvent: { pageY: 400, timestamp: 1000 } });
  fireEvent(h, 'responderRelease', { nativeEvent: { pageY: 400, timestamp: 1080 } });
}

/** Open the sheet to `to` by tapping its handle (at most two taps). */
export function expandSheet(to: Exclude<Snap, 'peek'> = 'half') {
  for (let i = 0; i < 3 && sheetSnap() !== to; i++) tapHandle();
  expect(sheetSnap()).toBe(to);
}

/** Queries scoped to the sheet's body (the current tab's view), e.g. when the base map and a tab both draw a map. */
export const inSheet = () => within(screen.getByTestId('sheet-body'));
