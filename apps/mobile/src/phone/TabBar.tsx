import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { config } from '../config';
import { colors, glass } from '../theme';
import { TAB_BAR_PADDING, type PhoneLayout } from './layout';

/** The five views (v1.1 / v1.3), in tab-bar order. */
export const PHONE_TABS = [
  { key: 'plan', label: 'Map' },
  { key: 'kbyg', label: 'Before You Go' },
  { key: 'reports', label: 'Reports' },
  { key: 'port', label: 'Ports' },
  { key: 'stops', label: 'Stops' },
] as const;
export type TabKey = (typeof PHONE_TABS)[number]['key'];

/**
 * Floating pill tab bar (rule 6): frosted glass, inset from both screen edges and from the
 * bottom safe area (home indicator); the active tab is a filled blue pill; every tab ≥ 44 pt.
 */
export function TabBar({ layout, active, onPress }: { layout: PhoneLayout; active: string; onPress: (k: TabKey) => void }) {
  const f = layout.tabBar;
  return (
    <View style={[styles.bar, { left: f.x, top: f.y, width: f.width, height: f.height }]} accessibilityRole="tablist" testID="tab-bar">
      {PHONE_TABS.map((t) => {
        const on = active === t.key;
        return (
          <Pressable
            key={t.key}
            accessibilityRole="tab"
            accessibilityLabel={t.label}
            accessibilityState={{ selected: on }}
            onPress={() => onPress(t.key)}
            style={[styles.tab, on && styles.tabOn]}
            testID={`tab-${t.key}`}
          >
            <Text style={[styles.label, on && styles.labelOn]} numberOfLines={2}>
              {t.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    position: 'absolute',
    flexDirection: 'row',
    padding: TAB_BAR_PADDING,
    borderRadius: 30,
    backgroundColor: glass.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: glass.edge,
  },
  tab: { flex: 1, minHeight: config.phone.minTarget, borderRadius: 24, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 2 },
  tabOn: { backgroundColor: colors.blue },
  label: { color: colors.muted, fontSize: config.phone.minFontSize, lineHeight: 14, fontWeight: '700', textAlign: 'center' },
  labelOn: { color: '#fff' },
});
