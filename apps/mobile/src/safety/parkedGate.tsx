import React, { createContext, useContext, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useLocation } from '../location/LocationContext';
import { useNav } from '../navigation/NavContext';
import { inNavigationSession } from '../navigation/navState';
import { colors, space } from '../theme';
import type { MotionState } from './motionGate';

/**
 * THE parked-only gate: Phase 8, shared with Phases 9, 10 and 12. One rule in one module, used
 * by every surface that could distract a driver: cameras, previews, uploads (hazard reports,
 * photos), sponsored content, the stops & services directory (Phase 12: search typing and
 * browsing), and the truck-profile editor's text entry.
 *
 *   A gated surface is open only while the device reports the truck PARKED
 *   and the driver has not switched the app to Driving.
 *
 *  - "unknown" counts as moving, so the gate fails closed. That covers no fix yet, stale or
 *    inaccurate fixes, and creeping between the speed thresholds (motionGate.ts).
 *  - Pre-trip planning does not open the gate by itself. A phone that is moving is treated as
 *    driving even before a trip starts: the header safety rule wins (flagged in the Phase 8
 *    report).
 *  - While a navigation session is active and the truck is not parked, the app is navigation
 *    only. Every gated surface is replaced by the navigation UI (App shell → NavigateScreen).
 *  - Addendum v1.3: the Parked / Driving toggle (the v1.1 §5 header toggle, on the phone). The
 *    driver's choice can only ADD restriction: "Driving" locks every gated surface at once, with
 *    the same plain-language notices; "Parked" hands the decision back to the motion state, so
 *    it never unlocks a phone that is moving or not yet confirmed still. (v1.1 says "Parked
 *    unlocks everything"; the header safety rule wins — flagged in the v1.3 report.)
 *
 * Gated children are not mounted while the gate is locked, so they cannot fetch or refresh
 * anything. Nothing outside this module compares a motion state with 'parked'; an architecture
 * test enforces that.
 */
export type ParkedSurface = 'cameras' | 'previews' | 'uploads' | 'sponsored' | 'directory' | 'profile-edit';

export const PARKED_SURFACES: readonly ParkedSurface[] = ['cameras', 'previews', 'uploads', 'sponsored', 'directory', 'profile-edit'];

/** What the driver said with the Parked / Driving toggle. */
export type DriverMode = 'parked' | 'driving';

/** The toggle's two segments, in order (screens never spell the modes themselves). */
export const DRIVER_MODE_OPTIONS: ReadonlyArray<{ mode: DriverMode; label: string; hint: string }> = [
  { mode: 'parked', label: 'Parked', hint: 'Parked-only features open once your phone confirms the truck is stopped.' },
  { mode: 'driving', label: 'Driving', hint: 'Locks cameras, report buttons and browsing until you switch back to Parked.' },
];

export type GateLocked = { open: false; surface: ParkedSurface; reason: 'moving' | 'not-confirmed-parked' | 'driver-says-driving'; notice: string };
export type GateDecision = { open: true; surface: ParkedSurface } | GateLocked;

/** Plain-language lock notices: what is locked and when it comes back. */
export const LOCK_NOTICE: Record<ParkedSurface, string> = {
  cameras: 'Traffic cameras are available when you’re parked.',
  previews: 'Previews are available when you’re parked.',
  uploads: 'Reports and photos can be sent when you’re parked.',
  sponsored: 'Sponsored places are shown when you’re parked.',
  directory: 'Stops and services can be searched when you’re parked.',
  'profile-edit': 'Truck profiles can be edited when you’re parked.',
};

const isParked = (motion: MotionState): boolean => motion === 'parked';

/** The rule itself: pure, so every surface gets the same answer for the same motion state and mode. */
export function parkedGate(surface: ParkedSurface, motion: MotionState, mode: DriverMode = 'parked'): GateDecision {
  if (mode === 'driving') return { open: false, surface, reason: 'driver-says-driving', notice: LOCK_NOTICE[surface] };
  if (isParked(motion)) return { open: true, surface };
  return { open: false, surface, reason: motion === 'moving' ? 'moving' : 'not-confirmed-parked', notice: LOCK_NOTICE[surface] };
}

/** True when an active navigation session isn't parked, so the app shows the navigation UI and nothing else. */
export function navigationOnly(motion: MotionState, navigationSessionActive: boolean, mode: DriverMode = 'parked'): boolean {
  return navigationSessionActive && (mode === 'driving' || !isParked(motion));
}

/**
 * What the toggle shows besides the driver's choice: "Parked" was chosen, but the motion state
 * has not confirmed the truck is still, so parked-only features stay locked for now.
 */
export function awaitingParkedConfirmation(motion: MotionState, mode: DriverMode): boolean {
  return mode === 'parked' && !isParked(motion);
}

interface DriverModeValue {
  mode: DriverMode;
  setMode(mode: DriverMode): void;
}

// Outside a provider (screens rendered on their own in tests) the mode adds no restriction.
const DriverModeCtx = createContext<DriverModeValue>({ mode: 'parked', setMode: () => undefined });

/** The Parked / Driving toggle's state. Kept in memory: a new app start is back to "Parked" (motion decides). */
export function DriverModeProvider({ children, initial = 'parked' }: { children: React.ReactNode; initial?: DriverMode }) {
  const [mode, setMode] = useState<DriverMode>(initial);
  const value = useMemo(() => ({ mode, setMode }), [mode]);
  return <DriverModeCtx.Provider value={value}>{children}</DriverModeCtx.Provider>;
}

export function useDriverMode(): DriverModeValue {
  return useContext(DriverModeCtx);
}

export function useParkedGate(surface: ParkedSurface): GateDecision {
  return parkedGate(surface, useLocation().motion, useDriverMode().mode);
}

export function useNavigationOnly(): boolean {
  const { state } = useNav();
  return navigationOnly(useLocation().motion, inNavigationSession(state), useDriverMode().mode);
}

/** The toggle's caveat, for the toggle itself (see awaitingParkedConfirmation). */
export function useAwaitingParkedConfirmation(): boolean {
  return awaitingParkedConfirmation(useLocation().motion, useDriverMode().mode);
}

/** The plain-language notice shown in place of a locked surface. */
export function LockNotice({ gate }: { gate: GateLocked }) {
  return (
    <View style={styles.lock} testID={`locked-${gate.surface}`}>
      <Text style={styles.lockText}>{gate.notice}</Text>
      {gate.reason === 'driver-says-driving' ? <DrivingHint /> : null}
    </View>
  );
}

/** Why a surface is locked when the driver chose Driving (it stays locked until they switch back). */
export const DRIVING_HINT = 'You chose Driving. Switch to Parked once you’ve stopped somewhere safe.';
export function DrivingHint() {
  return (
    <Text style={styles.lockHint} testID="driving-hint">
      {DRIVING_HINT}
    </Text>
  );
}

/**
 * Renders `children` only while the gate is open. Otherwise it renders `fallback`, or the
 * standard lock notice when no fallback is given.
 */
export function ParkedOnly({ surface, children, fallback }: { surface: ParkedSurface; children: React.ReactNode; fallback?: React.ReactNode }) {
  const gate = useParkedGate(surface);
  if (gate.open) return <>{children}</>;
  return <>{fallback ?? <LockNotice gate={gate} />}</>;
}

const styles = StyleSheet.create({
  lock: { backgroundColor: colors.surface, borderRadius: 12, padding: space.md, marginVertical: space.sm },
  lockText: { color: colors.text, fontSize: 17, fontWeight: '600', textAlign: 'center' },
  lockHint: { color: colors.muted, fontSize: 15, textAlign: 'center', marginTop: space.xs },
});
