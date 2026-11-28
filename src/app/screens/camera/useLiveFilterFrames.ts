import { useSharedValue } from 'react-native-reanimated';
import { useFrameOutput } from 'react-native-vision-camera';
import type { SkImage } from '@shopify/react-native-skia';
import { Skia } from '@shopify/react-native-skia';
import { counterRotationDeg, type FrameInfo } from './liveFilterMath';

/**
 * Camera frames -> Skia. The frame thread wraps each frame's hardware buffer as an SkImage (zero
 * copy, YUV) and publishes it through a shared value that the Skia canvas on the UI thread draws.
 * With `dropFramesWhileBusy` a slow canvas just skips frames instead of queueing them.
 */
export function useLiveFilterFrames() {
  const image = useSharedValue<SkImage | null>(null);
  const info = useSharedValue<FrameInfo>({ w: 1, h: 1, turn: 0, mirrored: false });
  const produced = useSharedValue(0);

  const frameOutput = useFrameOutput({
    // 4:3 portrait, like the photo: the filtered view lines up with the native preview.
    targetResolution: { width: 768, height: 1024 },
    pixelFormat: 'yuv',
    dropFramesWhileBusy: true,
    onFrame(frame) {
      'worklet';
      try {
        // shortcut: no CPU fallback; frames without a native buffer are skipped and the native preview shows.
        if (!frame.hasNativeBuffer) return;
        const buffer = frame.getNativeBuffer();
        let next: SkImage;
        try {
          next = Skia.Image.MakeImageFromNativeBuffer(buffer.pointer);
        } finally {
          buffer.release();
        }
        info.value = {
          w: frame.width,
          h: frame.height,
          turn: counterRotationDeg(frame.orientation),
          mirrored: frame.isMirrored,
        };
        const old = image.value;
        image.value = next;
        old?.dispose();
        produced.value += 1;
      } finally {
        frame.dispose();
      }
    },
  });

  return { frameOutput, image, info, produced };
}
