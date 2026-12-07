import React from 'react';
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
 *   A gated surface is open only while the device reports the truck PARKED.
 *
 *  - "unknown" counts as moving, so the gate fails closed. That covers no fix yet, stale or
 *    inaccurate fixes, and creeping between the speed thresholds (motionGate.ts).
 *  - Pre-trip planning does not open the gate by itself. A phone that is moving is treated as
 *    driving even before a trip starts: the header safety rule wins (flagged in the Phase 8
 *    report).
 *  - While a navigation session is active and the truck is not parked, the app is navigation
 *    only. Every gated surface is replaced by the navigation UI (App shell → NavigateScreen).
 *
 * Gated children are not mounted while the gate is locked, so they cannot fetch or refresh
 * anything. Nothing outside this module compares a motion state with 'parked'; an architecture
 * test enforces that.
 */
export type ParkedSurface = 'cameras' | 'previews' | 'uploads' | 'sponsored' | 'directory' | 'profile-edit';

export const PARKED_SURFACES: readonly ParkedSurface[] = ['cameras', 'previews', 'uploads', 'sponsored', 'directory', 'profile-edit'];

export type GateLocked = { open: false; surface: ParkedSurface; reason: 'moving' | 'not-confirmed-parked'; notice: string };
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

/** The rule itself: pure, so every surface gets the same answer for the same motion state. */
export function parkedGate(surface: ParkedSurface, motion: MotionState): GateDecision {
  if (isParked(motion)) return { open: true, surface };
  return { open: false, surface, reason: motion === 'moving' ? 'moving' : 'not-confirmed-parked', notice: LOCK_NOTICE[surface] };
}

/** True when an active navigation session isn't parked, so the app shows the navigation UI and nothing else. */
export function navigationOnly(motion: MotionState, navigationSessionActive: boolean): boolean {
  return navigationSessionActive && !isParked(motion);
}

export function useParkedGate(surface: ParkedSurface): GateDecision {
  return parkedGate(surface, useLocation().motion);
}

export function useNavigationOnly(): boolean {
  const { state } = useNav();
  return navigationOnly(useLocation().motion, inNavigationSession(state));
}

/** The plain-language notice shown in place of a locked surface. */
export function LockNotice({ gate }: { gate: GateLocked }) {
  return (
    <View style={styles.lock} testID={`locked-${gate.surface}`}>
      <Text style={styles.lockText}>{gate.notice}</Text>
    </View>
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
});
