import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { CAMERA_CATEGORY_LABEL, CameraCategorySchema, type CameraCategory, type CameraOnRoute, type Route } from '@drayvision/shared';
import { useApi } from '../api/ApiContext';
import { Chip } from '../components/ui';
import { config } from '../config';
import { ParkedOnly } from '../safety/parkedGate';
import { colors, space } from '../theme';
import { CameraItem } from './CameraItem';

const CATEGORIES = CameraCategorySchema.options;

/**
 * Cameras along a route ahead of `fromAlongM`, nearest-first, filterable by the three camera
 * groups. Parked-only through the shared gate: while the gate is locked the list isn't mounted,
 * so nothing is fetched and no image is requested.
 */
export function RouteCameras({ route, fromAlongM }: { route: Route; fromAlongM: number }) {
  return (
    <ParkedOnly surface="cameras">
      <CameraList route={route} fromAlongM={fromAlongM} />
    </ParkedOnly>
  );
}

type Load = { status: 'loading' } | { status: 'ok'; cameras: CameraOnRoute[] } | { status: 'error' };

function CameraList({ route, fromAlongM }: { route: Route; fromAlongM: number }) {
  const api = useApi();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [only, setOnly] = useState<CameraCategory | null>(null);
  // Re-ask only when the truck has moved on by a meaningful distance, not on every fix.
  const from = Math.floor(fromAlongM / 100) * 100;

  useEffect(() => {
    let live = true;
    const get = () =>
      api.cameraCorridor(route.geometry, from).then(
        (r) => live && setLoad({ status: 'ok', cameras: r.cameras }),
        () => live && setLoad((l) => (l.status === 'ok' ? l : { status: 'error' })),
      );
    void get();
    const t = setInterval(() => void get(), config.cameras.corridorRefreshSeconds * 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [api, route.route_id, route.geometry, from]);

  if (load.status === 'loading') return <Text style={styles.muted}>Finding cameras on your route…</Text>;
  if (load.status === 'error') return <Text style={styles.muted}>Couldn’t load cameras for this route.</Text>;
  const counts = new Map<CameraCategory, number>();
  for (const c of load.cameras) counts.set(c.camera.category, (counts.get(c.camera.category) ?? 0) + 1);
  const shown = only ? load.cameras.filter((c) => c.camera.category === only) : load.cameras;
  return (
    <View testID="route-cameras">
      <View style={styles.filters}>
        <Chip label={`All (${load.cameras.length})`} selected={only === null} onPress={() => setOnly(null)} testID="camera-filter-ALL" />
        {CATEGORIES.map((cat) => (
          <Chip key={cat} label={`${CAMERA_CATEGORY_LABEL[cat]} (${counts.get(cat) ?? 0})`} selected={only === cat} onPress={() => setOnly(only === cat ? null : cat)} testID={`camera-filter-${cat}`} />
        ))}
      </View>
      {load.cameras.length === 0 ? <Text style={styles.muted}>No traffic cameras along this route.</Text> : null}
      {shown.map((c) => (
        <CameraItem key={c.camera.id} camera={c.camera} aheadM={Math.max(0, c.distance_along_route_m - fromAlongM)} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  filters: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: space.xs },
  muted: { color: colors.muted, fontSize: 15, paddingVertical: space.sm },
});
