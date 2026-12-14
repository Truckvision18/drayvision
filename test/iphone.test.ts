import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Addendum v1.3 checks that read files rather than render screens (the rendered checks live in
 * apps/mobile/__tests__/phone.test.tsx):
 *  - launch: the spec's web clip (apple-mobile-web-app-capable, black-translucent status bar,
 *    theme color #07182e) has no web build to apply to — the driver app is native — so the
 *    native equivalent is checked instead: full-screen portrait, light status bar from the first
 *    frame, the launch screen and window on the app navy;
 *  - rule 8 across the whole app source: no text under 12 pt, no horizontal scrolling.
 */

const root = resolve(import.meta.dirname, '..');
const ios = join(root, 'apps/mobile/ios/DrayVision');
const src = join(root, 'apps/mobile/src');
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
const sources = walk(src).filter((f) => /\.(ts|tsx)$/.test(f));
const NAVY = [0x07, 0x18, 0x2e];

describe('Addendum v1.3 launch (native equivalent of the web clip)', () => {
  it('Info.plist: light status bar from launch, per-screen control from JS, portrait only', () => {
    const plist = readFileSync(join(ios, 'Info.plist'), 'utf8');
    expect(plist).toMatch(/<key>UIStatusBarStyle<\/key>\s*<string>UIStatusBarStyleLightContent<\/string>/);
    // React Native's StatusBar works through the view controller (YES is required for apps built with the iOS 27 SDK).
    expect(plist).toMatch(/<key>UIViewControllerBasedStatusBarAppearance<\/key>\s*<true\/>/);
    const orientations = /<key>UISupportedInterfaceOrientations<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? '';
    expect(orientations.match(/UIInterfaceOrientation\w+/g)).toEqual(['UIInterfaceOrientationPortrait']);
  });

  it('the launch screen and the window behind the app are the app navy #07182e', () => {
    const storyboard = readFileSync(join(ios, 'LaunchScreen.storyboard'), 'utf8');
    const bg = /<color key="backgroundColor" red="([\d.]+)" green="([\d.]+)" blue="([\d.]+)"/.exec(storyboard);
    expect(bg && [bg[1], bg[2], bg[3]].map((c) => Math.round(Number(c) * 255))).toEqual(NAVY);
    expect(readFileSync(join(ios, 'SceneDelegate.swift'), 'utf8')).toMatch(/window\?\.backgroundColor = UIColor\(red: 7\.0 \/ 255\.0, green: 24\.0 \/ 255\.0, blue: 46\.0 \/ 255\.0, alpha: 1\.0\)/);
    expect(readFileSync(join(src, 'theme.ts'), 'utf8')).toMatch(/navy: '#07182e'/);
  });
});

describe('Addendum v1.3 rule 8 across the app source', () => {
  it('no text under 12 pt', () => {
    const small = sources.flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)].filter((m) => Number(m[1]) < 12).map((m) => `${f.slice(src.length + 1)}: ${m[0]}`),
    );
    expect(small).toEqual([]);
  });

  it('no horizontal scrolling anywhere', () => {
    const horizontal = sources.filter((f) => /<(ScrollView|FlatList|SectionList)\b[^>]*\bhorizontal\b/s.test(readFileSync(f, 'utf8')));
    expect(horizontal).toEqual([]);
  });

  it('the minimum sizes are configured, not scattered: 44 pt targets, 12 pt text, 16+ pt search, 84 pt report cards', () => {
    const cfg = readFileSync(join(src, 'config/index.ts'), 'utf8');
    expect(cfg).toMatch(/minTarget: 44\b/);
    expect(cfg).toMatch(/minFontSize: 12\b/);
    expect(Number(/searchFontSize: (\d+)/.exec(cfg)?.[1])).toBeGreaterThanOrEqual(16);
    expect(Number(/reportCardMinHeight: (\d+)/.exec(cfg)?.[1])).toBeGreaterThanOrEqual(84);
  });
});
