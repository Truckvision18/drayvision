import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Pressable, StyleSheet, Text, View, type GestureResponderEvent } from 'react-native';
import { config } from '../config';
import { colors, glass } from '../theme';
import { dragClamp, locateFrame, locateVisible, nextSnapOnTap, sheetTop, snapForRelease, type PhoneLayout, type Snap } from './layout';
import { springAt } from './spring';

const SNAP_WORDS: Record<Snap, string> = { peek: 'Peek', half: 'Half', full: 'Full' };

/**
 * The draggable bottom sheet (Addendum v1.3 rule 4) and the locate button that rides on it.
 *
 *  - Exactly three snap points (peek / half / full). Dragging the handle moves the sheet and a
 *    release settles on the nearest snap (a fling goes one further); tapping the handle cycles
 *    peek → half → full → peek. VoiceOver: the handle is an adjustable control — swipe up/down.
 *  - The sheet sits on top of the tab bar (never over it) and its full height ends below the
 *    search / banner zone, so it never covers the turn banner.
 *  - The pinned peek bar (fit strip + arrival line + GO) is the sheet's bottom: it is the only
 *    content at peek and stays in thumb reach at every height. The body above it is hidden from
 *    VoiceOver and touch at peek.
 *  - The locate (◎) button sits above the sheet and moves with its height; it hides rather than
 *    enter the top third of the screen.
 *  - Snaps animate with a critically damped spring (UIKit's detent shape), carrying the release
 *    velocity; with the system Reduce Motion setting on, they jump.
 */
export function SheetHost({
  layout,
  snap,
  onSnap,
  body,
  peekBar,
  onLocate,
  locateEnabled,
}: {
  layout: PhoneLayout;
  snap: Snap;
  onSnap: (s: Snap) => void;
  body: React.ReactNode;
  peekBar: React.ReactNode;
  onLocate: () => void;
  locateEnabled: boolean;
}) {
  const p = config.phone;
  const heights = layout.sheet.heights;
  const reduceMotion = useReduceMotion();
  const [height, setHeightState] = useState(heights[snap]);
  const heightRef = useRef(height);
  const setHeight = useCallback((h: number) => {
    heightRef.current = h;
    setHeightState(h);
  }, []);
  const frame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  const releaseVelocity = useRef(0);
  const drag = useRef<{ startY: number; startH: number; lastY: number; lastT: number; v: number; moved: number } | null>(null);

  const stop = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  const animateTo = useCallback(
    (target: number, velocityPtPerMs: number) => {
      stop();
      if (reduceMotion) return setHeight(target);
      const from = heightRef.current;
      const started = Date.now();
      const step = () => {
        const s = springAt((Date.now() - started) / 1000, from, target, velocityPtPerMs * 1000, p.spring);
        setHeight(s.value);
        frame.current = s.done ? null : requestAnimationFrame(step);
      };
      frame.current = requestAnimationFrame(step);
    },
    [reduceMotion, setHeight, stop, p.spring],
  );

  // Settle on the current snap whenever it (or the screen, e.g. rotation) changes.
  const target = heights[snap];
  useEffect(() => {
    animateTo(target, releaseVelocity.current);
    releaseVelocity.current = 0;
  }, [target, animateTo]);
  useEffect(() => stop, [stop]);

  const release = (pageY: number) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const moved = Math.max(d.moved, Math.abs(pageY - d.startY));
    if (moved < p.sheet.tapSlop) {
      onSnap(nextSnapOnTap(snap));
      return;
    }
    const h = dragClamp(heights, d.startH + (d.startY - pageY));
    setHeight(h);
    const next = snapForRelease(heights, h, d.v);
    releaseVelocity.current = d.v;
    if (next === snap) {
      releaseVelocity.current = 0;
      animateTo(heights[snap], d.v);
    } else onSnap(next);
  };

  const handle = {
    onStartShouldSetResponder: () => true,
    onMoveShouldSetResponder: () => true,
    onResponderTerminationRequest: () => false,
    onResponderGrant: (e: GestureResponderEvent) => {
      stop();
      const { pageY, timestamp } = e.nativeEvent;
      drag.current = { startY: pageY, startH: heightRef.current, lastY: pageY, lastT: timestamp, v: 0, moved: 0 };
    },
    onResponderMove: (e: GestureResponderEvent) => {
      const d = drag.current;
      if (!d) return;
      const { pageY, timestamp } = e.nativeEvent;
      const dt = timestamp - d.lastT;
      if (dt > 0) d.v = (d.lastY - pageY) / dt;
      d.lastY = pageY;
      d.lastT = timestamp;
      d.moved = Math.max(d.moved, Math.abs(pageY - d.startY));
      setHeight(dragClamp(heights, d.startH + (d.startY - pageY)));
    },
    onResponderRelease: (e: GestureResponderEvent) => release(e.nativeEvent.pageY),
    onResponderTerminate: () => {
      drag.current = null;
      animateTo(heights[snap], 0);
    },
  };

  const top = sheetTop(layout, height);
  const bodyHidden = snap === 'peek';
  const locate = locateFrame(layout, height);
  const showLocate = locateVisible(layout, height) && snap !== 'full';
  const slop = Math.max(0, (p.minTarget - p.sheet.handleHeight) / 2);

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Center the map on my location"
        accessibilityState={{ disabled: !locateEnabled }}
        accessibilityElementsHidden={!showLocate}
        importantForAccessibility={showLocate ? 'auto' : 'no-hide-descendants'}
        disabled={!locateEnabled || !showLocate}
        onPress={onLocate}
        pointerEvents={showLocate ? 'auto' : 'none'}
        style={[styles.locate, { left: locate.x, top: locate.y, width: locate.width, height: locate.height, opacity: showLocate ? (locateEnabled ? 1 : 0.55) : 0 }]}
        testID="locate-button"
      >
        <Text style={styles.locateIcon}>◎</Text>
      </Pressable>
      <View
        style={[styles.sheet, { left: layout.sheet.x, width: layout.sheet.width, top, height: Math.max(height, 0) }]}
        testID="sheet"
        accessibilityValue={{ text: SNAP_WORDS[snap] }}
      >
        <View
          {...handle}
          hitSlop={{ top: slop, bottom: slop }}
          style={[styles.handle, { height: p.sheet.handleHeight }]}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel="Trip sheet"
          accessibilityValue={{ text: SNAP_WORDS[snap] }}
          accessibilityHint="Swipe up or down to resize. Double-tap to cycle sizes."
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }, { name: 'activate' }]}
          onAccessibilityAction={(e) => {
            const a = e.nativeEvent.actionName;
            if (a === 'activate') onSnap(nextSnapOnTap(snap));
            else if (a === 'increment') onSnap(snap === 'peek' ? 'half' : 'full');
            else if (a === 'decrement') onSnap(snap === 'full' ? 'half' : 'peek');
          }}
          testID="sheet-handle"
        >
          <View style={styles.grabber} />
        </View>
        <View
          style={styles.body}
          accessibilityElementsHidden={bodyHidden}
          importantForAccessibility={bodyHidden ? 'no-hide-descendants' : 'auto'}
          pointerEvents={bodyHidden ? 'none' : 'auto'}
          testID="sheet-body"
        >
          {body}
        </View>
        <View style={[styles.peekBar, { height: layout.sheet.peekBarHeight }]} testID="sheet-peek">
          {peekBar}
        </View>
      </View>
    </>
  );
}

/**
 * The system Reduce Motion setting. Assumed ON until iOS answers (a fraction of a second after
 * launch): a snap that jumps is never wrong, a spring the driver asked not to see is.
 */
function useReduceMotion(): boolean {
  const [on, setOn] = useState(true);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled().then(
      (v) => live && setOn(v),
      () => undefined,
    );
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setOn);
    return () => {
      live = false;
      sub?.remove();
    };
  }, []);
  return on;
}

const styles = StyleSheet.create({
  sheet: {
    position: 'absolute',
    overflow: 'hidden',
    borderRadius: 22,
    backgroundColor: glass.fillStrong,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: glass.edge,
  },
  handle: { alignItems: 'center', justifyContent: 'center' },
  grabber: { width: 40, height: 5, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.45)' },
  body: { flex: 1, overflow: 'hidden' },
  peekBar: { justifyContent: 'flex-end' },
  locate: {
    position: 'absolute',
    borderRadius: 22,
    backgroundColor: glass.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: glass.edge,
    alignItems: 'center',
    justifyContent: 'center',
  },
  locateIcon: { color: colors.text, fontSize: 24, fontWeight: '700' },
});
