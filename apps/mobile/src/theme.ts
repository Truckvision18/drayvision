/** Visual tokens. High contrast + large touch targets for in-cab use. */
export const colors = {
  bg: '#0f1419',
  surface: '#1b232c',
  text: '#f2f5f7',
  muted: '#9aa7b2',
  accent: '#f5a623',
  danger: '#e5484d',
  warn: '#f5a623',
  ok: '#30a46c',
  sponsored: '#8e7cc3',
  /** Addendum v1.3: the app navy (turn banner, web-clip theme color, status bar). */
  navy: '#07182e',
  /** Active tab pill, GO, the search button. */
  blue: '#2563eb',
  blueLight: '#3b82f6',
  /** Badge on the Bridges map button. */
  badge: '#dc2626',
};

/**
 * Frosted-glass panels floating over the map (v1.2 / v1.3 style). React Native has no backdrop
 * blur without a native module, so "glass" is a translucent navy fill with a light hairline edge.
 */
export const glass = {
  fill: 'rgba(7, 24, 46, 0.78)',
  fillStrong: 'rgba(7, 24, 46, 0.94)',
  edge: 'rgba(255, 255, 255, 0.16)',
};

/** Gradients (CSS linear-gradient strings: React Native's `backgroundImage` style). */
export const gradients = {
  go: 'linear-gradient(180deg, #3b82f6, #1d4ed8)',
  fits: 'linear-gradient(90deg, #166534, #15803d)',
  tight: 'linear-gradient(90deg, #92400e, #b45309)',
  blocked: 'linear-gradient(90deg, #7f1d1d, #991b1b)',
  neutral: 'linear-gradient(90deg, #1e293b, #334155)',
};

export const touch = { minTarget: 56 };
export const space = { xs: 4, sm: 8, md: 16, lg: 24 };
