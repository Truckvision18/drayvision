import React, { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { CameraStillSchema, type CameraStill as Still, type EmbedCamera } from '@drayvision/shared';
import { useApi } from '../api/ApiContext';
import { config } from '../config';
import { LockNotice, useParkedGate } from '../safety/parkedGate';
import { colors, space } from '../theme';
import { formatAge, formatImageTime } from './format';

type OkStill = Extract<Still, { status: 'OK' }>;
type Shown = { kind: 'loading' } | { kind: 'image'; still: OkStill } | { kind: 'message'; text: string; detail: string | null };

/**
 * One AUTHORIZED_EMBED camera's image, always with its timestamp in large type. A camera image
 * without a visible timestamp is never shown.
 *
 * Parked-only, through the shared gate. While the gate is locked this component isn't mounted,
 * so it neither shows nor requests anything. Images come from OUR API's still endpoint, never
 * from the camera source. The next request waits for the server's `next_refresh_at`, which the
 * server sets from the source's refresh interval.
 */
export function CameraStill({ camera }: { camera: EmbedCamera }) {
  const gate = useParkedGate('cameras');
  return gate.open ? <LiveStill camera={camera} /> : <LockNotice gate={gate} />;
}

function LiveStill({ camera }: { camera: EmbedCamera }) {
  const api = useApi();
  const [shown, setShown] = useState<Shown>({ kind: 'loading' });
  const [, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refreshMs = camera.refresh_interval_s * 1000;
    const next = (atMs: number) => {
      if (live) timer = setTimeout(load, Math.max(config.cameras.minStillRefreshMs, atMs - Date.now()));
    };
    function load(): void {
      api.cameraStill(camera.id).then(
        (raw) => {
          if (!live) return;
          // Checked again here, whatever client delivered it: an image without a valid timestamp
          // (or for a different camera) is never shown.
          const parsed = CameraStillSchema.safeParse(raw);
          if (!parsed.success || parsed.data.camera_id !== camera.id) {
            setShown({ kind: 'message', text: 'This camera’s image can’t be shown right now.', detail: null });
            return next(Date.now() + refreshMs);
          }
          const s = parsed.data;
          if (s.status === 'OK') {
            setShown({ kind: 'image', still: s });
            return next(Date.parse(s.next_refresh_at));
          }
          if (s.status === 'STALE') {
            setShown({ kind: 'message', text: s.message, detail: `Newest image: ${formatImageTime(s.last_timestamp, new Date())}` });
            return next(Date.now() + refreshMs);
          }
          setShown({ kind: 'message', text: s.message, detail: null });
          return next(Date.now() + s.retry_after_s * 1000);
        },
        () => {
          if (!live) return;
          // We can no longer vouch for the image on screen, so it goes.
          setShown({ kind: 'message', text: 'Couldn’t reach DrayVision for this camera.', detail: null });
          next(Date.now() + refreshMs);
        },
      );
    }
    load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [api, camera.id, camera.refresh_interval_s]);

  // Keeps "n min ago" honest between refreshes, only while an image is on screen.
  useEffect(() => {
    if (shown.kind !== 'image') return;
    const t = setInterval(() => setTick((n) => n + 1), config.cameras.ageTickSeconds * 1000);
    return () => clearInterval(t);
  }, [shown.kind]);

  if (shown.kind === 'loading') return <Text style={styles.muted}>Loading camera image…</Text>;
  if (shown.kind === 'message') {
    return (
      <View style={styles.message} testID={`camera-message-${camera.id}`}>
        <Text style={styles.messageText}>{shown.text}</Text>
        {shown.detail ? <Text style={styles.muted}>{shown.detail}</Text> : null}
      </View>
    );
  }
  const { still } = shown;
  const now = new Date();
  const time = formatImageTime(still.timestamp, now);
  const captured = still.timestamp_kind === 'CAPTURED';
  return (
    <View testID={`camera-still-${camera.id}`}>
      <Image
        testID={`camera-image-${camera.id}`}
        source={{ uri: `data:${still.image.content_type};base64,${still.image.data_base64}` }}
        style={styles.image}
        resizeMode="contain"
        accessibilityLabel={`${camera.name} camera image, ${captured ? 'taken' : 'received'} ${time}`}
      />
      <View style={styles.timeRow}>
        <Text testID={`camera-timestamp-${camera.id}`} style={styles.time} accessibilityRole="text">
          {captured ? 'Taken' : 'Received'} {time}
        </Text>
        <Text style={styles.age}>{formatAge(still.timestamp, now)}</Text>
      </View>
      {captured ? null : <Text style={styles.muted}>The camera didn’t report when it took this image; this is when DrayVision received it.</Text>}
      <Text style={styles.attribution}>{still.attribution}</Text>
    </View>
  );
}

export const CAMERA_TIMESTAMP_FONT_SIZE = 24;

const styles = StyleSheet.create({
  image: { width: '100%', aspectRatio: 16 / 9, marginTop: space.sm, borderRadius: 8, backgroundColor: '#000' },
  timeRow: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: space.sm, marginTop: space.xs },
  time: { color: colors.text, fontSize: CAMERA_TIMESTAMP_FONT_SIZE, fontWeight: '800' },
  age: { color: colors.muted, fontSize: 16 },
  muted: { color: colors.muted, fontSize: 14, marginTop: space.xs },
  message: { backgroundColor: colors.bg, borderRadius: 8, padding: space.sm, marginTop: space.sm },
  messageText: { color: colors.text, fontSize: 16 },
  attribution: { color: colors.muted, fontSize: 12, marginTop: space.xs },
});
