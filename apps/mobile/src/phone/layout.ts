import { config, type MobileConfig } from '../config';

/**
 * Addendum v1.3: the iPhone layout, as pure geometry. Everything floats over a full-screen map
 * and is placed from config.phone plus the device's safe-area insets, so nothing tappable sits
 * under the Dynamic Island / notch, the home indicator or the rounded screen corners.
 *
 *   ┌───────────────────────────────┐  ← top safe-area inset (island / notch)
 *   │ [LIVE]          [Parked|Driving]   status row
 *   │ [ Where to?          Go  🎤 ]  │   search pill
 *   │ [ ↱ In 0.3 mi — Doremus Ave ]  │   navy turn banner (when there is a route)
 *   │ © MapTiler © OpenStreetMap     │   map attribution (always visible)
 *   │                          (B)(C) │   right-edge map buttons (peek only)
 *   │ (◎)                      (P)(S) │   locate: rides on top of the sheet
 *   │ ╭──────── sheet ──────────────╮ │   peek / half / full
 *   │ │ body (half, full)           │ │
 *   │ │ fit strip · arrival · ▶ GO  │ │   pinned at the sheet's bottom: GO stays in thumb reach
 *   │ ╰─────────────────────────────╯ │
 *   │ ( Map  Before  Reports Ports Stops )  floating pill tab bar
 *   └───────────────────────────────┘  ← bottom safe-area inset (home indicator)
 *
 * Thumb-reach rule: only the search pill and the Parked/Driving toggle are tappable in the top
 * third of the screen (the attribution links are legal notices, not trip-setup actions). The
 * map buttons and the locate button are placed below the top third, and hidden whenever the
 * sheet would push them into it.
 */

export type PhoneConfig = MobileConfig['phone'];
export interface Size {
  width: number;
  height: number;
}
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}
export interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The sheet's three snap points: exactly three. */
export const SNAPS = ['peek', 'half', 'full'] as const;
export type Snap = (typeof SNAPS)[number];

/** Right-edge map buttons, top to bottom (left to right, then down, in the 2 × 2 grid). */
export const MAP_CONTROLS = ['bridges', 'cameras', 'parking', 'scales'] as const;
export type MapControl = (typeof MAP_CONTROLS)[number];

export const bottomOf = (f: Frame): number => f.y + f.height;
export const rightOf = (f: Frame): number => f.x + f.width;

export interface PhoneLayout {
  screen: Size;
  insets: Insets;
  /** y below which the bottom two thirds start. */
  topThird: number;
  statusRow: Frame;
  /** The Parked/Driving toggle, right end of the status row. */
  toggle: Frame;
  search: Frame;
  banner: Frame;
  /** The attribution line under the banner zone: never covered by the sheet. */
  attribution: Frame;
  tabBar: Frame;
  /** The five tab targets inside the tab bar. */
  tabs: Frame[];
  /** Right-edge map buttons, laid out for the peek state (hidden above peek). */
  controls: { columns: 1 | 2; frame: Frame; cells: Record<MapControl, Frame> };
  sheet: {
    x: number;
    width: number;
    /** y of the sheet's bottom edge (it sits on top of the tab bar, never over it). */
    bottom: number;
    /** Snap heights (visible sheet height, handle included). */
    heights: Record<Snap, number>;
    /** The pinned peek bar (fit strip + arrival line + GO), measured from the sheet's bottom. */
    peekBarHeight: number;
  };
  /** The GO button, at the bottom-right of the pinned peek bar (same place at every snap). */
  go: Frame;
  locate: {
    x: number;
    size: number;
    /** Largest sheet height at which the locate button stays below the top third. */
    maxSheetHeight: number;
  };
}

/** GO: a large pill (≥ 48 pt tall, rule 5). */
export const GO_SIZE = { width: 104, height: 52 };
/** Padding inside the pinned peek bar. */
export const PEEK_PADDING = 10;
/** Padding inside the floating tab bar around the five tab targets. */
export const TAB_BAR_PADDING = 6;

export function phoneLayout(screen: Size, insets: Insets, p: PhoneConfig = config.phone): PhoneLayout {
  const W = screen.width;
  const H = screen.height;
  const left = insets.left + p.edgeInset;
  const contentWidth = W - insets.left - insets.right - 2 * p.edgeInset;
  const topThird = H / 3;

  // Top zone, stacked under the island / notch.
  const statusRow: Frame = { x: left, y: insets.top + p.topGap, width: contentWidth, height: p.statusRowHeight };
  const toggleWidth = Math.min(contentWidth * 0.6, 4 * p.minTarget + 2 * p.gap);
  const toggle: Frame = { x: rightOf(statusRow) - toggleWidth, y: statusRow.y, width: toggleWidth, height: p.statusRowHeight };
  const search: Frame = { x: left, y: bottomOf(statusRow) + p.gap, width: contentWidth, height: p.searchHeight };
  const banner: Frame = { x: left, y: bottomOf(search) + p.gap, width: contentWidth, height: p.bannerHeight };
  const attribution: Frame = { x: left, y: bottomOf(banner) + 2, width: contentWidth, height: p.attributionHeight };

  // Bottom zone: the floating tab bar clears the home indicator; the sheet sits on top of it.
  const tabBar: Frame = { x: left, y: H - insets.bottom - p.bottomGap - p.tabBarHeight, width: contentWidth, height: p.tabBarHeight };
  const tabWidth = (contentWidth - 2 * TAB_BAR_PADDING) / 5;
  const tabs: Frame[] = Array.from({ length: 5 }, (_, i) => ({
    x: tabBar.x + TAB_BAR_PADDING + i * tabWidth,
    y: tabBar.y + TAB_BAR_PADDING,
    width: tabWidth,
    height: p.tabBarHeight - 2 * TAB_BAR_PADDING,
  }));
  const sheetX = insets.left + p.sheet.sideInset;
  const sheetWidth = W - insets.left - insets.right - 2 * p.sheet.sideInset;
  const sheetBottom = tabBar.y - p.gap;

  // Snap heights. Full: everything below the search / banner zone. Half: ~47 % of the screen,
  // but never so tall that the locate button riding on the sheet would enter the top third.
  const full = Math.floor(sheetBottom - (bottomOf(attribution) + p.gap));
  const peek = Math.min(p.sheet.peek, full - 2 * p.sheet.minStep);
  const locateMax = sheetBottom - (topThird + p.gap + p.minTarget);
  const half = Math.floor(clamp(Math.min(p.sheet.halfFraction * H, locateMax), peek + p.sheet.minStep, full - p.sheet.minStep));

  const peekBarHeight = peek - p.sheet.handleHeight;
  const go: Frame = {
    x: sheetX + sheetWidth - PEEK_PADDING - GO_SIZE.width,
    y: sheetBottom - PEEK_PADDING - GO_SIZE.height,
    width: GO_SIZE.width,
    height: GO_SIZE.height,
  };

  return {
    screen,
    insets,
    topThird,
    statusRow,
    toggle,
    search,
    banner,
    attribution,
    tabBar,
    tabs,
    controls: controlsLayout({ right: rightOf(statusRow), top: Math.max(topThird, bottomOf(attribution)) + p.gap, bottom: sheetBottom - peek - p.gap }, p),
    sheet: { x: sheetX, width: sheetWidth, bottom: sheetBottom, heights: { peek, half, full }, peekBarHeight },
    go,
    locate: { x: left, size: p.minTarget, maxSheetHeight: locateMax },
  };
}

/**
 * The four map buttons as one column on the right edge when it fits between the top third and
 * the peek sheet, else as a 2 × 2 cluster (iPhone mini / SE). Bottom-aligned: as close to the
 * driver's thumb as the peek sheet allows.
 */
function controlsLayout(area: { right: number; top: number; bottom: number }, p: PhoneConfig): PhoneLayout['controls'] {
  const c = p.control;
  const cellHeight = c.size + c.labelHeight;
  const oneColumn = MAP_CONTROLS.length * cellHeight + (MAP_CONTROLS.length - 1) * c.spacing;
  const columns: 1 | 2 = oneColumn <= area.bottom - area.top ? 1 : 2;
  const rows = MAP_CONTROLS.length / columns;
  const height = rows * cellHeight + (rows - 1) * c.spacing;
  const width = columns * c.cellWidth + (columns - 1) * c.spacing;
  const frame: Frame = { x: area.right - width, y: area.bottom - height, width, height };
  const cells = {} as Record<MapControl, Frame>;
  MAP_CONTROLS.forEach((k, i) => {
    const row = Math.floor(i / columns);
    const col = i % columns;
    cells[k] = { x: frame.x + col * (c.cellWidth + c.spacing), y: frame.y + row * (cellHeight + c.spacing), width: c.cellWidth, height: cellHeight };
  });
  return { columns, frame, cells };
}

/** The sheet's top edge for a given visible height. */
export const sheetTop = (l: PhoneLayout, height: number): number => l.sheet.bottom - height;

/** The grab handle's hit area at a given sheet height (the visual zone, extended to the minimum target). */
export function handleFrame(l: PhoneLayout, height: number, p: PhoneConfig = config.phone): Frame {
  const slop = Math.max(0, (p.minTarget - p.sheet.handleHeight) / 2);
  return { x: l.sheet.x, y: sheetTop(l, height) - slop, width: l.sheet.width, height: p.sheet.handleHeight + 2 * slop };
}

/** The locate (◎) button rides on top of the sheet: it moves with the sheet's height. */
export function locateFrame(l: PhoneLayout, sheetHeight: number, p: PhoneConfig = config.phone): Frame {
  return { x: l.locate.x, y: sheetTop(l, sheetHeight) - p.gap - l.locate.size, width: l.locate.size, height: l.locate.size };
}

/** Whether the locate button is shown (and tappable) at this sheet height. */
export const locateVisible = (l: PhoneLayout, sheetHeight: number): boolean => sheetHeight <= l.locate.maxSheetHeight + 0.5;

/**
 * Where a drag ends. A fast release (a fling) goes one snap further in its direction; otherwise
 * the nearest snap wins. `velocity` is in pt/ms, positive = the sheet growing (finger moving up).
 */
export function snapForRelease(heights: Record<Snap, number>, height: number, velocity: number, p: PhoneConfig = config.phone): Snap {
  if (Math.abs(velocity) >= p.sheet.flingVelocity) {
    if (velocity > 0) return SNAPS.find((s) => heights[s] > height + 1) ?? 'full';
    return [...SNAPS].reverse().find((s) => heights[s] < height - 1) ?? 'peek';
  }
  let best: Snap = 'peek';
  for (const s of SNAPS) if (Math.abs(heights[s] - height) < Math.abs(heights[best] - height)) best = s;
  return best;
}

/** Tapping the handle cycles peek → half → full → peek. */
export function nextSnapOnTap(s: Snap): Snap {
  return s === 'peek' ? 'half' : s === 'half' ? 'full' : 'peek';
}

/** Switching tabs opens the sheet from peek to half, so the new tab's content shows; half and full stay. */
export function snapOnTabSwitch(s: Snap): Snap {
  return s === 'peek' ? 'half' : s;
}

/** Re-tapping the tab you are on: collapse an open sheet to peek, or open a peeking one to half (one-handed). */
export function snapOnActiveTabTap(s: Snap): Snap {
  return s === 'peek' ? 'half' : 'peek';
}

/** Drag range: a little rubber band past the smallest and largest snaps. */
export function dragClamp(heights: Record<Snap, number>, h: number, p: PhoneConfig = config.phone): number {
  return clamp(h, heights.peek - p.sheet.overdrag, heights.full + p.sheet.overdrag);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

/**
 * Reference devices for the layout checks (logical points, portrait): the addendum's 375 / 393 /
 * 430 pt widths. The insets are the commonly published portrait safe-area insets for each model,
 * not values measured here; the simulator run in the acceptance checklist confirms them.
 */
export const REFERENCE_DEVICES = {
  'iPhone SE (3rd gen), 375 × 667': { screen: { width: 375, height: 667 }, insets: { top: 20, right: 0, bottom: 0, left: 0 } },
  'iPhone 13 mini, 375 × 812': { screen: { width: 375, height: 812 }, insets: { top: 50, right: 0, bottom: 34, left: 0 } },
  'iPhone 15 / 16, 393 × 852': { screen: { width: 393, height: 852 }, insets: { top: 59, right: 0, bottom: 34, left: 0 } },
  'iPhone 15 Pro Max / 16 Plus, 430 × 932': { screen: { width: 430, height: 932 }, insets: { top: 59, right: 0, bottom: 34, left: 0 } },
} as const satisfies Record<string, { screen: Size; insets: Insets }>;
