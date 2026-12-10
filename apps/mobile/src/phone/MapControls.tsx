import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { config } from '../config';
import { useMapLayers } from '../map/MapLayersContext';
import { LOCK_NOTICE } from '../safety/parkedGate';
import { colors, glass } from '../theme';
import { MAP_CONTROLS, type MapControl, type PhoneLayout } from './layout';

const CONTROL: Record<MapControl, { icon: string; label: string; a11y: string }> = {
  bridges: { icon: '🌉', label: 'Bridges', a11y: 'Bridges and truck restrictions layer' },
  cameras: { icon: '📷', label: 'Cams', a11y: 'Traffic cameras layer' },
  parking: { icon: '🅿️', label: 'Parking', a11y: 'Truck parking layer' },
  scales: { icon: '⚖️', label: 'Scales', a11y: 'Scales layer' },
};

/** How long the "cameras are parked-only" notice stays up after a tap on the locked Cams button. */
const NOTICE_MS = 4_000;

/**
 * Round iOS-style map buttons on the right edge (rule 3): 44 pt circular glass buttons with a
 * short label under each. Each toggles its map layer:
 *   Bridges → truck restrictions (low clearances, weight limits, bans), with a red badge
 *             counting the low bridges on the selected route;
 *   Cams    → traffic cameras — parked-only through the shared gate: while locked it shows a
 *             lock and the plain-language notice, and nothing is drawn or fetched;
 *   Parking / Scales → the TRUCK_PARKING / SCALE facilities.
 * Shown at peek only: above peek the sheet would cover them.
 */
export function MapControls({ layout, lowBridges }: { layout: PhoneLayout; lowBridges: number }) {
  const { toggles, setLayer, kinds, setKind, blocked } = useMapLayers();
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  const state: Record<MapControl, { on: boolean; toggle: () => void; locked: boolean }> = {
    bridges: { on: toggles.hazards, toggle: () => setLayer('hazards', !toggles.hazards), locked: false },
    cameras: {
      on: toggles.cameras,
      toggle: () => {
        setLayer('cameras', !toggles.cameras);
        if (blocked.cameras && !toggles.cameras) setNotice(LOCK_NOTICE.cameras);
      },
      locked: Boolean(blocked.cameras),
    },
    parking: { on: kinds.parking, toggle: () => setKind('parking', !kinds.parking), locked: false },
    scales: { on: kinds.scales, toggle: () => setKind('scales', !kinds.scales), locked: false },
  };
  const f = layout.controls.frame;
  return (
    <>
      {MAP_CONTROLS.map((k) => {
        const cell = layout.controls.cells[k];
        const s = state[k];
        const badge = k === 'bridges' && lowBridges > 0 ? lowBridges : 0;
        const a11y = [
          CONTROL[k].a11y,
          s.on ? 'on' : 'off',
          s.locked ? `locked: ${LOCK_NOTICE.cameras}` : null,
          badge ? `${badge} low bridge${badge === 1 ? '' : 's'} on this route` : null,
        ]
          .filter(Boolean)
          .join(', ');
        return (
          <Pressable
            key={k}
            accessibilityRole="switch"
            accessibilityLabel={a11y}
            accessibilityState={{ checked: s.on }}
            onPress={s.toggle}
            style={[styles.cell, { left: cell.x, top: cell.y, width: cell.width, height: cell.height }]}
            testID={`map-control-${k}`}
          >
            <View style={[styles.circle, s.on && styles.circleOn]}>
              <Text style={styles.icon}>{CONTROL[k].icon}</Text>
              {s.locked ? <Text style={styles.lock}>🔒</Text> : null}
              {badge ? (
                <View style={styles.badge} testID="bridges-badge">
                  <Text style={styles.badgeText}>{badge}</Text>
                </View>
              ) : null}
            </View>
            <Text style={styles.label} numberOfLines={1}>
              {CONTROL[k].label}
            </Text>
          </Pressable>
        );
      })}
      {notice ? (
        <View style={[styles.notice, { right: layout.screen.width - f.x + config.phone.gap, top: layout.controls.cells.cameras.y }]} accessibilityLiveRegion="polite" testID="map-controls-notice">
          <Text style={styles.noticeText}>{notice}</Text>
        </View>
      ) : null}
    </>
  );
}

const size = config.phone.control.size;
const styles = StyleSheet.create({
  cell: { position: 'absolute', alignItems: 'center' },
  circle: {
    width: size,
    height: size,
    borderRadius: size / 2,
    backgroundColor: glass.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: glass.edge,
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleOn: { backgroundColor: colors.blue, borderColor: colors.blueLight },
  icon: { fontSize: 20 },
  lock: { position: 'absolute', bottom: -2, right: -4, fontSize: 12 },
  badge: {
    position: 'absolute',
    top: -4,
    right: -6,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 4,
    backgroundColor: colors.badge,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: { color: '#fff', fontSize: 12, fontWeight: '800' },
  label: { color: colors.text, fontSize: config.phone.minFontSize, lineHeight: config.phone.control.labelHeight, fontWeight: '700', textShadowColor: 'rgba(0,0,0,0.8)', textShadowRadius: 3 },
  notice: { position: 'absolute', maxWidth: 220, backgroundColor: glass.fillStrong, borderRadius: 12, padding: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: glass.edge },
  noticeText: { color: colors.text, fontSize: 14, fontWeight: '600' },
});
