import { PHOTO_LABEL_TEXT, type DriverPhoto, type DriverPhotos as DriverPhotosData } from '@drayvision/shared';
import React from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api/ApiContext';
import { dayText } from '../contrib/format';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space } from '../theme';

/**
 * Verified driver photos (Phases 9 + 10). Parked only, like every preview image. Each photo comes
 * from our API (blurred, metadata-free) and says when it was taken, when a driver last confirmed
 * it, how it was verified, and — when disputed — that a reviewer is checking.
 */
export function DriverPhotos({ photos }: { photos: DriverPhotosData }) {
  if (photos.status === 'NONE_YET' || photos.photos.length === 0) {
    return (
      <Text style={styles.muted} testID="driver-photos">
        {photos.message ?? 'No verified driver photos yet.'}
      </Text>
    );
  }
  return (
    <ParkedOnly surface="previews">
      <View style={styles.list} testID="driver-photos">
        {photos.photos.map((p) => (
          <Item key={p.id} p={p} />
        ))}
      </View>
    </ParkedOnly>
  );
}

function Item({ p }: { p: DriverPhoto }) {
  const api = useApi();
  const labels = p.labels.map((l) => PHOTO_LABEL_TEXT[l]).join(', ');
  return (
    <View style={styles.item} testID={`driver-photo-${p.id}`}>
      <Image source={api.contributionPhotoSource(p.image_path)} style={styles.photo} resizeMode="cover" accessibilityLabel={`Driver photo: ${labels}`} testID={`driver-photo-image-${p.id}`} />
      <Text style={styles.strong}>{labels}</Text>
      <Text style={styles.muted} testID={`driver-photo-dates-${p.id}`}>
        Taken {dayText(p.captured_at)}
        {p.captured_at_source === 'UPLOAD_TIME' ? ' (upload date)' : ''} · {p.last_confirmed_at ? `Last confirmed ${dayText(p.last_confirmed_at)}` : 'Not re-confirmed yet'}
      </Text>
      <Text style={styles.muted}>
        {p.verified_via === 'MODERATOR' ? 'Verified by a moderator' : 'Confirmed by other drivers'} · {p.attribution}
      </Text>
      {p.status === 'DISPUTED' ? (
        <Text style={styles.warn} testID={`driver-photo-disputed-${p.id}`}>
          {p.dispute ?? 'Disputed — a reviewer is checking.'}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: space.md },
  item: { gap: space.xs },
  photo: { width: '100%', aspectRatio: 4 / 3, borderRadius: 8, backgroundColor: colors.bg },
  strong: { color: colors.text, fontSize: 16, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 15 },
  warn: { color: colors.warn, fontSize: 15, fontWeight: '600' },
});
