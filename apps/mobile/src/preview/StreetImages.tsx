import type { StreetImage, StreetLevel } from '@drayvision/shared';
import React, { useState } from 'react';
import {
  Image,
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useApi } from '../api/ApiContext';
import { Button } from '../components/ui';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space, touch } from '../theme';
import { captureLabel, imageCaveats } from './format';

/**
 * Street-level imagery (Phase 9). Parked-only (the shared gate). Every image carries its
 * attribution, licence and capture date; an old or distant image says so. Images come from our
 * API only. A Google Street View image never shares a screen with our (non-Google) maps: it
 * opens on its own full screen with nothing else on it.
 */
export function StreetImages({
  street,
  targetNoun,
}: {
  street: StreetLevel;
  targetNoun: string;
}) {
  return (
    <ParkedOnly surface="previews">
      {street.status !== 'OK' ? (
        <Text style={styles.muted} testID="street-level-message">
          {street.message}
        </Text>
      ) : (
        <View style={styles.list}>
          {street.images.map(img =>
            img.display === 'INLINE' ? (
              <InlineImage key={img.id} img={img} targetNoun={targetNoun} />
            ) : (
              <OwnScreenImage key={img.id} img={img} targetNoun={targetNoun} />
            ),
          )}
        </View>
      )}
    </ParkedOnly>
  );
}

function Caption({
  img,
  targetNoun,
}: {
  img: StreetImage;
  targetNoun: string;
}) {
  const a = img.attribution;
  const credit = [a.text, a.license].filter(Boolean).join(' · ');
  return (
    <View style={styles.caption}>
      <Text style={styles.captured} testID={`street-image-captured-${img.id}`}>
        {captureLabel(img)}
      </Text>
      {imageCaveats(img, targetNoun).map(c => (
        <Text
          key={c}
          style={styles.caveat}
          testID={`street-image-caveat-${img.id}`}
        >
          {c}
        </Text>
      ))}
      <Pressable
        accessibilityRole={a.link_url ? 'link' : 'text'}
        disabled={!a.link_url}
        onPress={() => a.link_url && void Linking.openURL(a.link_url)}
        style={styles.attribution}
        testID={`street-image-attribution-${img.id}`}
      >
        <Text style={styles.attributionText}>{credit}</Text>
      </Pressable>
    </View>
  );
}

function InlineImage({
  img,
  targetNoun,
}: {
  img: StreetImage;
  targetNoun: string;
}) {
  const api = useApi();
  return (
    <View testID={`street-image-${img.id}`}>
      <Image
        source={api.previewImageSource(img.image_path)}
        style={styles.image}
        resizeMode="cover"
        accessibilityLabel={`Street-level photo near the ${targetNoun}`}
      />
      <Caption img={img} targetNoun={targetNoun} />
    </View>
  );
}

/** Google Maps Platform Terms §3.2.3(e)(ii): no Street View imagery on a screen with a non-Google map. */
function OwnScreenImage({
  img,
  targetNoun,
}: {
  img: StreetImage;
  targetNoun: string;
}) {
  const api = useApi();
  const [open, setOpen] = useState(false);
  return (
    <View testID={`street-image-${img.id}`}>
      <Button
        label="View street-level photo (opens on its own screen)"
        kind="secondary"
        onPress={() => setOpen(true)}
        testID={`street-image-open-${img.id}`}
      />
      <Text style={styles.muted}>
        {captureLabel(img)} · {img.attribution.text}
      </Text>
      {open ? (
        // Mounted only while open: no Google image element exists on the KBYG screen.
        <Modal
          visible={open}
          animationType="slide"
          presentationStyle="fullScreen"
          onRequestClose={() => setOpen(false)}
        >
          <View style={styles.own} testID={`own-screen-${img.id}`}>
            {/* No map on this screen — only the photo, its date and "Google Maps". */}
            <Image
              source={api.previewImageSource(img.image_path, { noStore: true })}
              style={styles.image}
              resizeMode="contain"
              accessibilityLabel={`Street-level photo near the ${targetNoun}`}
            />
            <Caption img={img} targetNoun={targetNoun} />
            <Button
              label="Close"
              onPress={() => setOpen(false)}
              testID={`own-screen-close-${img.id}`}
            />
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: space.md },
  image: {
    width: '100%',
    aspectRatio: 16 / 10,
    borderRadius: 8,
    backgroundColor: '#000',
  },
  caption: { marginTop: space.xs, gap: 2 },
  captured: { color: colors.text, fontSize: 16, fontWeight: '700' },
  caveat: { color: colors.warn, fontSize: 15, fontWeight: '600' },
  attribution: { minHeight: 44, justifyContent: 'center' },
  attributionText: {
    color: colors.muted,
    fontSize: 14,
    textDecorationLine: 'underline',
  },
  muted: { color: colors.muted, fontSize: 15 },
  own: {
    flex: 1,
    backgroundColor: colors.bg,
    padding: space.lg,
    justifyContent: 'center',
    gap: space.md,
  },
});

export const PREVIEW_MIN_TARGET = touch.minTarget;
