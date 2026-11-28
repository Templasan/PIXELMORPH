import { useCallback, useEffect } from 'react';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { useFrameOutput } from 'react-native-vision-camera';
import type { SkImage } from '@shopify/react-native-skia';
import { Skia } from '@shopify/react-native-skia';
import type { FrameInfo } from './liveFilterMath';
import { runTracking, type Slot, type TrackOutput, type Wanted } from './arFrameTracking';

// Tracking runs at most this often; the frame thread stays free for the camera in between.
const TRACK_EVERY_MS = 50;

export interface TrackOptions {
  /** Anchors to follow; null leaves tracking off. */
  wanted: Wanted[] | null;
  onResult: (out: TrackOutput) => void;
  /** Called once if the frame has no readable luma plane (e.g. some emulators). */
  onUnavailable: () => void;
}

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
export function useLiveFilterFrames(draw: boolean, track: TrackOptions) {
  const image = useSharedValue<SkImage | null>(null);
  const info = useSharedValue<FrameInfo>({ w: 1, h: 1, turn: 0, mirrored: false });
  const produced = useSharedValue(0);
  const drawOn = useSharedValue(draw);
  const wantedSv = useSharedValue<Wanted[] | null>(track.wanted);
  const slotsSv = useSharedValue<Slot[]>([]);
  const lastTrack = useSharedValue(0);
  const unavailable = useSharedValue(false);
  const { onResult, onUnavailable } = track;
  useEffect(() => {
    drawOn.value = draw;
  }, [draw, drawOn]);
  useEffect(() => {
    wantedSv.value = track.wanted;
    if (!track.wanted) slotsSv.value = [];
  }, [track.wanted, wantedSv, slotsSv]);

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
        // shortcut: no CPU fallback; frames without a native buffer are skipped and the tint shows.
        if (drawOn.value && frame.hasNativeBuffer) {
          const buffer = frame.getNativeBuffer();
          let snap: SkImage;
          try {
            snap = Skia.Image.MakeImageFromNativeBuffer(buffer.pointer);
          } finally {
            buffer.release();
          }
          scheduleOnRN(deliver, snap, nextInfo);
        }
        const wanted = wantedSv.value;
        const now = Date.now();
        if (wanted && !unavailable.value && now - lastTrack.value >= TRACK_EVERY_MS) {
          lastTrack.value = now;
          try {
            const plane = frame.getPlanes()[0];
            const luma = new Uint8Array(plane.getPixelBuffer());
            const r = runTracking(
              luma,
              plane.width,
              plane.height,
              plane.bytesPerRow,
              nextInfo,
              wanted,
              slotsSv.value
            );
            slotsSv.value = r.slots;
            scheduleOnRN(onResult, r.out);
          } catch (e) {
            console.log('PM_TRACK_UNAVAILABLE', String(e));
            unavailable.value = true;
            scheduleOnRN(onUnavailable);
          }
        }
      } catch (e) {
        console.log('PM_FRAME_ERROR', String(e));
      } finally {
        frame.dispose();
      }
    },
  });

  return { frameOutput, image, info, produced };
}
