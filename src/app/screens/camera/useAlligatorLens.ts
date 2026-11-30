import { useCallback, useEffect, useRef, useState } from 'react';
import { useSharedValue } from 'react-native-reanimated';
import { detectLiveFace } from '../../../../modules/pixelmorph-video-export/src';
import type { FrameInfo } from './liveFilterMath';
import { lerpPose, readingToPose, type LensPose } from './alligatorLensMath';
import type { EyeSpots } from './lensEyeCrop';
import type { LensTrack } from './lensTrack';

/** A face not seen for this long is gone: the alligator disappears and the hint comes back. */
const LOST_AFTER_MS = 1000;
/** Weight of a new detection against the last one: light, the drawing eases on top of it. */
const SMOOTH = 0.75;
/** A track stops growing after this long: about 30 MB of eye crops. */
const TRACK_MAX_MS = 5 * 60 * 1000;

export interface LensTap {
  on: ReturnType<typeof useSharedValue<boolean>>;
  /** `luma`: one grey byte per char (see useLiveFilterFrames). */
  onFace: (luma: string, w: number, h: number, info: FrameInfo) => void;
  /** Where the frame thread cuts the user's eyes; null until a face with eyes is found. */
  eyes: ReturnType<typeof useSharedValue<EyeSpots | null>>;
  /** The eye crops (lensEyeCrop), one byte per char. */
  onEyes: (crops: string) => void;
}

/** The latest eye crops as RGBA bytes; `version` grows with each new pair. */
export interface EyeCrops {
  bytes: Uint8Array | null;
  version: number;
}

/** What the lens shows now, for a photo: the GL view (head and eyes) as a PNG, in the view's size. */
export interface LensShot {
  uri: string;
  width: number;
  height: number;
}

/** What the GL view registers so a photo can carry the head; null when it cannot. */
export type LensCapture = () => Promise<LensShot | null>;

/**
 * Alligator lens state. The frame thread hands small luma pictures to `onFace` every 70 ms (extra ones
 * are dropped while a detection runs); the native ML Kit detector answers on a background thread; the GL view eases
 * towards `target` every frame so the head moves between detections too.
 */
/** `front`: the front camera, whose preview is shown mirrored. */
export function useAlligatorLens(active: boolean, front: boolean) {
  const target = useRef<LensPose | null>(null);
  const capture = useRef<LensCapture | null>(null);
  const on = useSharedValue(active);
  const eyes = useSharedValue<EyeSpots | null>(null);
  const crops = useRef<EyeCrops>({ bytes: null, version: 0 });
  /** While a video records: what the lens saw, from `t0`. */
  const track = useRef<(LensTrack & { t0: number }) | null>(null);
  /** Width / height of the upright detector picture, for the track. */
  const aspect = useRef(3 / 4);
  const record = (sample: (t: number, tr: LensTrack) => void) => {
    const tr = track.current;
    if (!tr) return;
    const t = Date.now() - tr.t0;
    if (t <= TRACK_MAX_MS) sample(t, tr);
  };
  const inFlight = useRef(false);
  const seenAt = useRef(0);
  const frontRef = useRef(front);
  frontRef.current = front;
  const timing = useRef({ total: 0, count: 0, loggedAt: 0 });
  const [found, setFound] = useState(true);

  useEffect(() => {
    on.value = active;
    if (!active) {
      target.current = null;
      eyes.value = null;
      setFound(true);
    }
  }, [active, on, eyes]);

  const onFace = useCallback(async (luma: string, w: number, h: number, info: FrameInfo) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const started = Date.now();
      // ML Kit turns the picture upright clockwise; the frame's own `turn` does the same.
      const face = await detectLiveFace(luma, w, h, ((info.turn % 360) + 360) % 360);
      const now = Date.now();
      const tm = timing.current;
      tm.total += now - started;
      tm.count += 1;
      if (now - tm.loggedAt > 1000) {
        console.log(
          'PM_LENS_MS',
          Math.round(tm.total / tm.count),
          `${tm.count}/s`,
          `${w}x${h}`,
          `mouth=${face ? face.mouth.toFixed(3) : '-'}`,
          `eyeW=${face ? face.eyeW.toFixed(3) : '-'}`
        );
        timing.current = { total: 0, count: 0, loggedAt: now };
      }
      if (face) {
        // Flip only when the detector's picture and the preview differ: the front camera's frames
        // already come mirrored like its preview (the phones showed the head on the wrong side).
        const flip = frontRef.current !== info.mirrored;
        const seen = readingToPose(face, flip);
        target.current = lerpPose(target.current, seen, SMOOTH);
        record((t, tr) => tr.poses.push({ t, pose: seen }));
        // The crops follow the newest reading, not the smoothed one: they are cut from the frame.
        eyes.value =
          seen.ew > 0
            ? { ax: seen.ax, ay: seen.ay, bx: seen.bx, by: seen.by, ew: seen.ew, mirrored: flip }
            : null;
        seenAt.current = now;
        setFound(true);
      } else if (now - seenAt.current > LOST_AFTER_MS) {
        target.current = null;
        eyes.value = null;
        record((t, tr) => tr.poses.push({ t, pose: null }));
        setFound(false);
      }
    } catch (e) {
      console.log('PM_LENS_ERROR', String(e));
    } finally {
      inFlight.current = false;
    }
  }, []);

  const onEyes = useCallback((s: string) => {
    const bytes =
      crops.current.bytes?.length === s.length ? crops.current.bytes : new Uint8Array(s.length);
    for (let i = 0; i < s.length; i += 1) bytes[i] = s.charCodeAt(i);
    crops.current = { bytes, version: crops.current.version + 1 };
    // The live buffer is reused; the track keeps its own copy.
    record((t, tr) => tr.eyes.push({ t, bytes: bytes.slice() }));
  }, []);

  /** Starts keeping what the lens sees, for a video that starts recording now. */
  const startTrack = useCallback(() => {
    track.current = { t0: Date.now(), poses: [], eyes: [], aspect: aspect.current };
  }, []);

  /** Stops keeping it and hands it over (empty when nothing was kept). */
  const stopTrack = useCallback((): LensTrack => {
    const tr = track.current;
    track.current = null;
    return tr
      ? { poses: tr.poses, eyes: tr.eyes, aspect: tr.aspect }
      : { poses: [], eyes: [], aspect: aspect.current };
  }, []);

  /** The head as seen at the shutter press, as a PNG over the preview, or null when no face is in view. */
  const snapshot = useCallback(async () => {
    if (!target.current || Date.now() - seenAt.current > LOST_AFTER_MS || !capture.current)
      return null;
    const shot = await capture.current();
    return shot ? { ...shot, mirrored: frontRef.current } : null;
  }, []);

  return {
    target,
    capture,
    crops,
    found,
    snapshot,
    startTrack,
    stopTrack,
    tap: { on, onFace, eyes, onEyes } satisfies LensTap,
  };
}
