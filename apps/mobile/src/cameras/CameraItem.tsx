import React from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { CAMERA_CATEGORY_LABEL, type Camera, type CameraCondition } from '@drayvision/shared';
import { Button } from '../components/ui';
import { formatDistance } from '../navigation/format';
import { colors, space } from '../theme';
import { CameraStill } from './CameraStill';
import { formatAge, formatImageTime } from './format';

/** "I-95 · Northbound": the roadway and the direction the camera watches, as the source states them. */
export function cameraWhere(c: Camera): string | null {
  const parts = [c.roadway, c.direction].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * One camera in a list. Authorized cameras show their image (with its timestamp, from our API).
 * Every other camera is a link-out: name, location, last-known conditions and the official camera
 * page, with no image. The link-out is the intended presentation for cameras we may not embed,
 * not an error state.
 */
export function CameraItem({ camera, aheadM }: { camera: Camera; aheadM: number | null }) {
  const where = cameraWhere(camera);
  return (
    <View style={styles.card} testID={`camera-item-${camera.id}`}>
      <View style={styles.header}>
        <Text style={styles.badge} testID={`camera-category-${camera.id}`}>
          {CAMERA_CATEGORY_LABEL[camera.category]}
        </Text>
        {aheadM !== null ? <Text style={styles.distance}>{aheadM < 50 ? 'Here' : `${formatDistance(aheadM)} ahead`}</Text> : null}
      </View>
      <Text style={styles.name}>{camera.name}</Text>
      {where ? <Text style={styles.where}>{where}</Text> : null}
      {camera.display === 'EMBED' ? <CameraStill camera={camera} /> : <CameraLinkOut camera={camera} />}
      <ConditionLine condition={camera.condition} />
    </View>
  );
}

/** A camera whose image we may not show: a link to the official camera page instead. Never an Image. */
export function CameraLinkOut({ camera }: { camera: Extract<Camera, { display: 'LINK_ONLY' }> }) {
  return (
    <View style={styles.linkOut} testID={`camera-linkout-${camera.id}`}>
      <Text style={styles.linkText}>See the live image on the official camera page.</Text>
      <Button label="Open official camera page" kind="secondary" onPress={() => void Linking.openURL(camera.official_page_url)} testID={`camera-open-${camera.id}`} />
      <Text style={styles.attribution}>{camera.source.attribution}</Text>
    </View>
  );
}

/**
 * Last-known conditions near the camera, in the reporting agency's words, with when they reported
 * it and who they are. Nothing is shown when nothing is reported: silence is not "all clear".
 */
function ConditionLine({ condition }: { condition: CameraCondition | null }) {
  if (!condition) return null;
  const now = new Date();
  return (
    <View style={styles.condition} testID="camera-condition">
      <Text style={styles.conditionText}>Reported nearby: {condition.summary}</Text>
      <Text style={styles.muted}>
        {formatImageTime(condition.as_of, now)} ({formatAge(condition.as_of, now)}) · {condition.attribution}
        {condition.more > 0 ? ` · ${condition.more} more nearby` : ''}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surface, padding: space.md, borderRadius: 12, marginBottom: space.sm },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space.sm },
  badge: { color: colors.bg, backgroundColor: colors.muted, fontSize: 12, fontWeight: '700', paddingHorizontal: space.sm, paddingVertical: 2, borderRadius: 10, overflow: 'hidden' },
  distance: { color: colors.text, fontSize: 15, fontWeight: '600' },
  name: { color: colors.text, fontSize: 18, fontWeight: '700', marginTop: space.xs },
  where: { color: colors.muted, fontSize: 15 },
  linkOut: { marginTop: space.sm, gap: space.xs },
  linkText: { color: colors.text, fontSize: 15 },
  condition: { marginTop: space.sm, borderLeftWidth: 3, borderLeftColor: colors.warn, paddingLeft: space.sm },
  conditionText: { color: colors.text, fontSize: 15 },
  muted: { color: colors.muted, fontSize: 13 },
  attribution: { color: colors.muted, fontSize: 12 },
});
