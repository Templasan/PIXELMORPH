// What the alligator lens saw during a video recording, kept to draw it over the video afterwards.
// Pure (no GL, no Skia) so Jest can run it.
import { lerpPose, type LensPose } from './alligatorLensMath';

/** One detection: ms since the recording started, and the pose (null = no face then). */
export interface PoseSample {
  t: number;
  pose: LensPose | null;
}

/** One pair of eye crops (lensEyeCrop's RGBA bytes) and when it was cut. */
export interface EyeSample {
  t: number;
  bytes: Uint8Array;
}

export interface LensTrack {
  poses: PoseSample[];
  eyes: EyeSample[];
  /** Width / height of the upright picture the face was found in (the poses' 0..1 refer to it). */
  aspect: number;
}

/**
 * Where a video's picture sits in the detector's picture, both centred crops of the same sensor
 * view: a narrower video (9:16 against 3:4) is the full height and a middle band of the width.
 * Returned as the size to draw the head at (the detector picture, scaled so the video part is
 * `videoW` x `videoH`) and the offset of the video part inside it.
 */
export function videoWindow(aspect: number, videoW: number, videoH: number) {
  const videoAspect = videoW / videoH;
  if (videoAspect < aspect) {
    const w = Math.round(videoH * aspect);
    return { w, h: videoH, x: Math.round((w - videoW) / 2), y: 0 };
  }
  const h = Math.round(videoW / aspect);
  return { w: videoW, h, x: 0, y: Math.round((h - videoH) / 2) };
}

/** A face this long without a detection is gone, as in the live lens. */
const GAP_MS = 1000;

/**
 * The head at `t` ms: between two detections it slides from one pose to the next, so the video
 * moves as smoothly as the live preview; before the first, after a lost face or past a long gap
 * there is no head.
 */
export function poseAt(poses: PoseSample[], t: number): LensPose | null {
  let i = poses.length - 1;
  while (i >= 0 && poses[i].t > t) i -= 1;
  if (i < 0) return null;
  const a = poses[i];
  if (!a.pose || t - a.t > GAP_MS) return null;
  const b = poses[i + 1];
  if (!b || !b.pose || b.t - a.t > GAP_MS) return a.pose;
  return lerpPose(a.pose, b.pose, (t - a.t) / (b.t - a.t));
}

/** The newest eye crops cut by `t` ms, or null when none is recent. */
export function eyesAt(eyes: EyeSample[], t: number): Uint8Array | null {
  let i = eyes.length - 1;
  while (i >= 0 && eyes[i].t > t) i -= 1;
  if (i < 0 || t - eyes[i].t > GAP_MS) return null;
  return eyes[i].bytes;
}
