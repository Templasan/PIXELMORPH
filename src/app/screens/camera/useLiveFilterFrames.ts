import { useCallback, useEffect } from 'react';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets';
import { useFrameOutput } from 'react-native-vision-camera';
import type { SkImage } from '@shopify/react-native-skia';
import { Skia } from '@shopify/react-native-skia';
import type { FrameInfo } from './liveFilterMath';
import { downsampleLuma } from '@modules/camera/ar/tracker';
import type { LensTap } from './useAlligatorLens';
import { cropEyes, pixelStrideOf } from './lensEyeCrop';
import { runTracking, type Slot, type TrackOutput, type Wanted } from './arFrameTracking';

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
export function useLiveFilterFrames(draw: boolean, track: TrackOptions, lens: LensTap) {
  const image = useSharedValue<SkImage | null>(null);
  const info = useSharedValue<FrameInfo>({ w: 1, h: 1, turn: 0, mirrored: false });
  const produced = useSharedValue(0);
  const drawOn = useSharedValue(draw);
  const wantedSv = useSharedValue<Wanted[] | null>(track.wanted);
  const slotsSv = useSharedValue<Slot[]>([]);
  const lastTrack = useSharedValue(0);
  const unavailable = useSharedValue(false);
  const trackErrorLogged = useSharedValue(false);
  const { onResult, onUnavailable } = track;
  const { on: lensOn, onFace, eyes: lensEyes, onEyes } = lens;
  const lastLens = useSharedValue(0);
  const lensTick = useSharedValue(0);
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
        if (wanted && !unavailable.value && now - lastTrack.value >= 50) {
          lastTrack.value = now;
          let luma: Uint8Array | null = null;
          let plane: ReturnType<typeof frame.getPlanes>[number] | null = null;
          try {
            plane = frame.getPlanes()[0];
            luma = new Uint8Array(plane.getPixelBuffer());
          } catch (e) {
            // Only a failed luma read means this device cannot track: switch to the gyro fallback.
            console.log('PM_TRACK_UNAVAILABLE', String(e));
            unavailable.value = true;
            scheduleOnRN(onUnavailable);
          }
          if (luma && plane) {
            try {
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
              if (!trackErrorLogged.value) {
                trackErrorLogged.value = true;
                console.log('PM_TRACK_ERROR', String(e));
              }
            }
          }
        }
        // Alligator lens: a small grey copy (about 320 px long) for the face detector every 70 ms
        // (the JS side drops copies that arrive while a detection runs), and colour crops of the
        // user's eyes where the last detection found them, which the head wears on its own eyes.
        if (lensOn.value && now - lastLens.value >= 70) {
          lastLens.value = now;
          try {
            const planes = frame.getPlanes();
            const plane = planes[0];
            const spots = lensEyes.value;
            // Eyes every other tick: cutting them is the frame thread's heaviest job.
            lensTick.value += 1;
            if (spots && planes.length >= 3 && lensTick.value % 2 === 0) {
              const plane3 = (k: number) => ({
                data: new Uint8Array(planes[k].getPixelBuffer()),
                bytesPerRow: planes[k].bytesPerRow,
                pixelStride: k === 0 ? 1 : pixelStrideOf(planes[k].bytesPerRow, planes[k].width),
              });
              scheduleOnRN(onEyes, cropEyes(plane3(0), plane3(1), plane3(2), nextInfo, spots));
            }
            const g = downsampleLuma(
              new Uint8Array(plane.getPixelBuffer()),
              plane.width,
              plane.height,
              plane.bytesPerRow,
              // About 320 px on the long side: smaller lost the face now and then on the Poco
              // (640x480 frames, a third), larger halved the A11's rate (831x597 frames, a half).
              Math.max(2, Math.round(Math.max(plane.width, plane.height) / 320))
            );
            // As a one-byte-per-char string: a typed array reaches the JS thread as a host object
            // whose per-byte reads cost ~1 s per picture; a string crosses as one copy. A 0 byte
            // would end the string on its way to Kotlin, so black becomes 1.
            for (let i = 0; i < g.data.length; i += 1) if (g.data[i] === 0) g.data[i] = 1;
            let bytes = '';
            for (let i = 0; i < g.data.length; i += 8192) {
              bytes += String.fromCharCode.apply(
                null,
                g.data.subarray(i, i + 8192) as unknown as number[]
              );
            }
            scheduleOnRN(onFace, bytes, g.w, g.h, nextInfo);
          } catch (e) {
            console.log('PM_LENS_FRAME_ERROR', String(e));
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
