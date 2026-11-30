import { memo, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors } from '@core/theme';
import { useARTracking, type ARAnchor } from '@modules/camera/ar';
import type { TrackStore } from './arTrackStore';

const BASE_SIZE = 56;

/**
 * RF-024: the AR anchors drawn over the live camera preview at the positions the image tracker
 * reports (store). Only when tracking is unavailable do they fall back to the device tilt
 * (gyroscope parallax). Tracking updates re-render this layer only, not the camera screen.
 */
export const ARAnchorsLayer = memo(function ARAnchorsLayer({
  anchors,
  selectedId,
  store,
  trackingOff,
  frameTop,
  frameScale,
}: {
  anchors: ARAnchor[];
  selectedId: string | null;
  store: TrackStore;
  trackingOff: boolean;
  /** The picture's top edge and height as fractions of the screen height. */
  frameTop: number;
  frameScale: number;
}) {
  const offset = useARTracking(trackingOff, 0.08);
  const out = useSyncExternalStore(store.subscribe, store.get);
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {anchors
        .filter((a) => a.visible)
        .map((a) => {
          const size = BASE_SIZE * a.scale;
          const selected = a.id === selectedId;
          const t = out?.results.find((r) => r.id === a.id && r.nonce === a.nonce);
          const x = t ? t.u : a.x + offset.x;
          const y = t ? frameTop + t.v * frameScale : a.y + offset.y;
          const lost = !trackingOff && (!t || t.state !== 'tracking');
          return (
            <View
              key={a.id}
              style={[
                styles.anchor,
                {
                  left: `${x * 100}%`,
                  top: `${y * 100}%`,
                  width: size,
                  height: size,
                  marginLeft: -size / 2,
                  marginTop: -size / 2,
                  opacity: lost ? 0.45 : 1,
                  transform: [{ rotate: `${a.rotation}deg` }],
                },
              ]}
            >
              <AnchorShape anchor={a} size={size} selected={selected} />
              {!trackingOff && (
                <View
                  style={[styles.dot, { backgroundColor: lost ? '#F5A524' : '#3DDC84' }]}
                  accessibilityLabel={lost ? 'Âncora perdida' : 'Âncora rastreada'}
                />
              )}
            </View>
          );
        })}
    </View>
  );
});

function AnchorShape({
  anchor,
  size,
  selected,
}: {
  anchor: ARAnchor;
  size: number;
  selected: boolean;
}) {
  const outline = selected ? { borderWidth: 2, borderColor: colors.branco } : null;
  switch (anchor.type) {
    case 'circle':
      return (
        <View
          style={[styles.fill, { backgroundColor: anchor.color, borderRadius: size / 2 }, outline]}
        />
      );
    case 'square':
      return <View style={[styles.fill, { backgroundColor: anchor.color }, outline]} />;
    case 'triangle':
      return (
        <View
          style={{
            width: 0,
            height: 0,
            borderLeftWidth: size / 2,
            borderRightWidth: size / 2,
            borderBottomWidth: size,
            borderLeftColor: 'transparent',
            borderRightColor: 'transparent',
            borderBottomColor: anchor.color,
          }}
        />
      );
    case 'text':
      return (
        <Text
          style={[styles.text, { color: anchor.color, fontSize: size / 2.5 }]}
          numberOfLines={1}
        >
          {anchor.text ?? 'Texto'}
        </Text>
      );
  }
}

const styles = StyleSheet.create({
  anchor: { position: 'absolute', alignItems: 'center', justifyContent: 'center' },
  dot: { position: 'absolute', top: -4, right: -4, width: 10, height: 10, borderRadius: 5 },
  fill: { width: '100%', height: '100%', opacity: 0.9 },
  text: { fontWeight: '700', textShadowColor: 'rgba(0,0,0,0.6)', textShadowRadius: 4 },
});
