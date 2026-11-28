import { useCallback } from 'react';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { useFrameOutput } from 'react-native-vision-camera';
import type { SkImage } from '@shopify/react-native-skia';
import { Skia } from '@shopify/react-native-skia';
import type { FrameInfo } from './liveFilterMath';

// 4:3 portrait, like the photo. Must be a stable object: a new one each render rebuilds the output and restarts the camera session.
const TARGET = { width: 540, height: 720 };

function publish(
  image: SharedValue<SkImage | null>,
  info: SharedValue<FrameInfo>,
  produced: SharedValue<number>,
  next: SkImage,
  nextInfo: FrameInfo
) {
  'worklet';
  const old = image.value;
  info.value = nextInfo;
  image.value = next;
  old?.dispose();
  produced.value += 1;
}

/**
 * Camera frames -> Skia. The frame thread wraps each frame's hardware buffer as an SkImage (zero
 * copy, YUV) and publishes it through a shared value that the Skia canvas on the UI thread draws.
 * With `dropFramesWhileBusy` a slow canvas just skips frames instead of queueing them.
 */
export function useLiveFilterFrames() {
  const image = useSharedValue<SkImage | null>(null);
  const info = useSharedValue<FrameInfo>({ w: 1, h: 1, turn: 0, mirrored: false });
  const produced = useSharedValue(0);

  // The frame runtime cannot reach the UI runtime directly (shared-value writes from it never woke
  // the canvas), so each finished image takes one hop through the JS thread.
  const deliver = useCallback(
    (snap: SkImage, nextInfo: FrameInfo) =>
      scheduleOnUI(publish, image, info, produced, snap, nextInfo),
    [image, info, produced]
  );

  const frameOutput = useFrameOutput({
    targetResolution: TARGET,
    pixelFormat: 'yuv',
    dropFramesWhileBusy: true,
    onFrame(frame) {
      'worklet';
      try {
        // shortcut: no CPU fallback; frames without a native buffer are skipped and the tint shows.
        if (!frame.hasNativeBuffer) return;
        const buffer = frame.getNativeBuffer();
        let snap: SkImage;
        try {
          snap = Skia.Image.MakeImageFromNativeBuffer(buffer.pointer);
        } finally {
          buffer.release();
        }
        const nextInfo = {
          w: frame.width,
          h: frame.height,
          turn:
            frame.orientation === 'right'
              ? -90
              : frame.orientation === 'left'
                ? 90
                : frame.orientation === 'down'
                  ? 180
                  : 0,
          mirrored: frame.isMirrored,
        };
        scheduleOnRN(deliver, snap, nextInfo);
      } catch (e) {
        console.log('PM_FRAME_ERROR', String(e));
      } finally {
        frame.dispose();
      }
    },
  });

  return { frameOutput, image, info, produced };
}
