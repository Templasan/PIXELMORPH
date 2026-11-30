import { memo, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors } from '@core/theme';
import type { TrackStore } from './arTrackStore';

/** Reticle at the picture centre: says whether the point under it can be tracked. */
const AROverlay = memo(function AROverlay({
  store,
  trackingOff,
  hint,
}: {
  store: TrackStore;
  trackingOff: boolean;
  hint: string | null;
}) {
  const out = useSyncExternalStore(store.subscribe, store.get);
  const ok = !!out?.centre;
  const color = trackingOff ? colors.texto : ok ? '#3DDC84' : '#F5A524';
  const label =
    hint ??
    (trackingOff
      ? 'Rastreamento indisponível neste aparelho'
      : ok
        ? 'Superfície detectada'
        : 'Aponte para uma superfície com textura');
  return (
    <View style={styles.root} pointerEvents="none">
      <View style={[styles.reticle, { borderColor: color }]}>
        <View style={[styles.cross, { backgroundColor: color }]} />
      </View>
      <View style={styles.label}>
        <Text style={[styles.labelText, hint ? styles.hintText : { color }]}>{label}</Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  root: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
  reticle: {
    width: 56,
    height: 56,
    borderWidth: 2,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cross: { width: 6, height: 6, borderRadius: 3 },
  label: {
    marginTop: 10,
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  labelText: { fontSize: 11, fontWeight: '600' },
  hintText: { fontSize: 14, color: '#F5A524', textAlign: 'center' },
});

export default AROverlay;
