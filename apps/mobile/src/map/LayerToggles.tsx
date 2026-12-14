import React, { useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { TOGGLEABLE_LAYERS, type ToggleableLayer } from '@drayvision/shared';
import { colors, space, touch } from '../theme';
import { useMapLayers, type KindLayer } from './MapLayersContext';

const LABELS: Record<ToggleableLayer, string> = {
  hazards: 'Truck restrictions',
  traffic: 'Traffic incidents',
  cameras: 'Traffic cameras',
  facilities: 'Facilities & truck gates',
  sponsored: 'Sponsored places',
};

/** Addendum v1.3: truck parking and scales are facility kinds with their own switches (and map buttons). */
const KIND_LABELS: Record<KindLayer, string> = { parking: 'Truck parking', scales: 'Scales' };

/**
 * Layer switches, shared by every map. Listed top-of-stack last, like the map draws them.
 * `inline`: part of a panel (the phone layout's Map tab sheet) instead of floating over a map.
 */
export function LayerToggles({ inline = false }: { inline?: boolean }) {
  const { toggles, setLayer, kinds, setKind, blocked } = useMapLayers();
  const [open, setOpen] = useState(false);
  return (
    <View style={inline ? styles.inline : styles.wrap} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((o) => !o)}
        style={[styles.button, inline && styles.buttonInline]}
        testID="layers-button"
      >
        <Text style={styles.buttonText}>{inline ? (open ? 'Map layers ▴' : 'Map layers ▾') : 'Layers'}</Text>
      </Pressable>
      {open ? (
        <View style={[styles.panel, inline && styles.panelInline]} testID="layers-panel">
          {TOGGLEABLE_LAYERS.map((l) => (
            <View key={l} style={styles.row}>
              <View style={styles.labelCol}>
                <Text style={styles.label}>{LABELS[l]}</Text>
                {blocked[l] ? (
                  <Text style={styles.note} testID={`layer-blocked-${l}`}>
                    {blocked[l]}
                  </Text>
                ) : null}
              </View>
              <Switch value={toggles[l]} onValueChange={(v) => setLayer(l, v)} testID={`toggle-${l}`} accessibilityLabel={LABELS[l]} />
            </View>
          ))}
          {(Object.keys(KIND_LABELS) as KindLayer[]).map((k) => (
            <View key={k} style={styles.row}>
              <View style={styles.labelCol}>
                <Text style={styles.label}>{KIND_LABELS[k]}</Text>
              </View>
              <Switch value={kinds[k]} onValueChange={(v) => setKind(k, v)} testID={`toggle-${k}`} accessibilityLabel={KIND_LABELS[k]} />
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', top: space.sm, right: space.sm, alignItems: 'flex-end', maxWidth: '90%' },
  inline: { alignSelf: 'stretch' },
  button: { minHeight: touch.minTarget, minWidth: touch.minTarget, paddingHorizontal: space.md, borderRadius: 12, backgroundColor: colors.surface, justifyContent: 'center' },
  buttonInline: { minHeight: 44, alignSelf: 'stretch' },
  buttonText: { color: colors.text, fontWeight: '700', fontSize: 15 },
  panel: { marginTop: space.xs, backgroundColor: colors.surface, borderRadius: 12, padding: space.sm, width: 280, maxWidth: '100%' },
  panelInline: { width: undefined, alignSelf: 'stretch' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48 },
  labelCol: { flexShrink: 1, paddingRight: space.sm },
  label: { color: colors.text, fontSize: 15 },
  note: { color: colors.warn, fontSize: 12 },
});
