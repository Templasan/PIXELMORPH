import { memo, useEffect, useMemo } from 'react';
import { StyleSheet } from 'react-native';
import {
  Canvas,
  FilterMode,
  Group,
  Rect,
  ImageShader,
  MipmapMode,
  Shader,
  Skia,
  type SkImage,
} from '@shopify/react-native-skia';
import { useDerivedValue, type SharedValue } from 'react-native-reanimated';
import {
  ADJUSTMENTS_SKSL,
  DEFAULT_SELECTIVE,
  toFullUniforms,
  type BasicAdjustments,
} from '@modules/photo-editor';
import { frameTransform, type FrameInfo } from './liveFilterMath';

// Logs "PM_FPS n" every 2 s while the Skia filter path runs (read in logcat as ReactNativeJS).
const LOG_FILTER_FPS = true;

const effect = Skia.RuntimeEffect.Make(ADJUSTMENTS_SKSL);
const SAMPLING = { filter: FilterMode.Linear, mipmap: MipmapMode.None };

interface Props {
  adjustments: BasicAdjustments;
  width: number;
  height: number;
  image: SharedValue<SkImage | null>;
  info: SharedValue<FrameInfo>;
  produced: SharedValue<number>;
}

/** The camera image through the editor's own colour shader, so the preview matches the photo. */
const LiveFilterView = memo(function LiveFilterView({
  adjustments,
  width,
  height,
  image,
  info,
  produced,
}: Props) {
  const uniforms = useMemo(
    () =>
      toFullUniforms(
        adjustments,
        { nitidez: 0, raio: 1, reducaoRuido: 0, luminancia: 0 },
        DEFAULT_SELECTIVE
      ),
    [adjustments]
  );
  // Until the first frame arrives the shader would paint solid black over the preview.
  const visible = useDerivedValue(() => (image.value ? 1 : 0));
  const transform = useDerivedValue(() => frameTransform(info.value, width, height));
  const rect = useDerivedValue(() => ({ x: 0, y: 0, width: info.value.w, height: info.value.h }));

  useEffect(() => {
    if (!LOG_FILTER_FPS) return;
    let last = produced.value;
    const timer = setInterval(() => {
      const now = produced.value;
      console.log(`PM_FPS ${(now - last) / 2}`);
      last = now;
    }, 2000);
    return () => clearInterval(timer);
  }, [produced]);

  if (!effect) return null;
  // ADJUSTMENTS_SKSL also declares `uniform shader maskImage`; it needs a child even when unused.
  return (
    <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
      <Group opacity={visible}>
        <Rect x={0} y={0} width={width} height={height}>
          <Shader source={effect} uniforms={uniforms}>
            <ImageShader
              image={image}
              fit="fill"
              rect={rect}
              transform={transform}
              sampling={SAMPLING}
            />
            <ImageShader
              image={image}
              fit="fill"
              rect={rect}
              transform={transform}
              sampling={SAMPLING}
            />
          </Shader>
        </Rect>
      </Group>
    </Canvas>
  );
});

export default LiveFilterView;
