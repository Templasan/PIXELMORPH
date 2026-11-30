// The alligator lens's eye crops: small colour pictures of the user's eyes, cut from a YUV camera
// frame on the frame thread. Pure (no Skia, no GL) so Jest can run it; every function is a worklet.
import { uprightToBuffer, type FrameInfo } from './liveFilterMath';

/** Size of one eye crop in pixels; its height is two thirds of its width, like an eye with lids. */
export const CROP_W = 96;
export const CROP_H = 64;

/** Where to cut: the two eye centres and the eye width, as fractions of the picture the preview shows. */
export interface EyeSpots {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  ew: number;
  /** The preview shows the frame mirrored. */
  mirrored: boolean;
}

export interface Plane {
  data: ArrayLike<number>;
  bytesPerRow: number;
  /** Bytes between two neighbouring samples: 1 planar, 2 for interleaved chroma. */
  pixelStride: number;
}

/**
 * Both eyes as RGBA, left eye on screen first, each CROP_W x CROP_H, row by row; alpha falls off to
 * an oval so the crop blends in. Returned as one byte per char: a string crosses to the JS thread as
 * one copy, a typed array as a slow host object. No byte is 0 (a 0 would end the string on its way
 * to native code), so the darkest value is 1.
 */
export function cropEyes(y: Plane, u: Plane, v: Plane, info: FrameInfo, eyes: EyeSpots): string {
  'worklet';
  // Copies of CROP_W / CROP_H: module constants do not reach the frame runtime (see trackerConfig).
  const CW = 96;
  const CH = 64;
  const swap = Math.abs(info.turn) === 90;
  const rw = swap ? info.h : info.w;
  const rh = swap ? info.w : info.h;
  const view = { ...info, mirrored: eyes.mirrored };
  // The crop covers the eye and its lids: 1.6 eye widths across.
  const du = eyes.ew * 1.6;
  const dv = (du * rw * (CH / CW)) / rh;
  const centres =
    eyes.ax <= eyes.bx
      ? [eyes.ax, eyes.ay, eyes.bx, eyes.by]
      : [eyes.bx, eyes.by, eyes.ax, eyes.ay];
  const codes: number[] = [];
  let out = '';
  // The picture-to-buffer map is affine: take it once per eye (corner and steps), not per pixel
  // (a sin and a cos for each of 12k pixels made the A11 drop frames).
  for (let e = 0; e < 2; e += 1) {
    const u0 = centres[e * 2] - du / 2;
    const v0 = centres[e * 2 + 1] - dv / 2;
    const o = uprightToBuffer(view, u0, v0);
    const ox = uprightToBuffer(view, u0 + du, v0);
    const oy = uprightToBuffer(view, u0, v0 + dv);
    const xi = (ox.x - o.x) / CW;
    const yi = (ox.y - o.y) / CW;
    const xj = (oy.x - o.x) / CH;
    const yj = (oy.y - o.y) / CH;
    for (let j = 0; j < CH; j += 1) {
      const fy = (j + 0.5) / CH - 0.5;
      for (let i = 0; i < CW; i += 1) {
        const fx = (i + 0.5) / CW - 0.5;
        const px = o.x + (i + 0.5) * xi + (j + 0.5) * xj;
        const py = o.y + (i + 0.5) * yi + (j + 0.5) * yj;
        const bx = Math.min(info.w - 1, Math.max(0, Math.floor(px)));
        const by = Math.min(info.h - 1, Math.max(0, Math.floor(py)));
        const yy = y.data[by * y.bytesPerRow + bx];
        const cx = bx >> 1;
        const cy = by >> 1;
        const cb = u.data[cy * u.bytesPerRow + cx * u.pixelStride] - 128;
        const cr = v.data[cy * v.bytesPerRow + cx * v.pixelStride] - 128;
        const r = yy + 1.402 * cr;
        const g = yy - 0.344136 * cb - 0.714136 * cr;
        const b = yy + 1.772 * cb;
        const d = Math.sqrt(4 * fx * fx + 4 * fy * fy);
        const a = (1 - d) / 0.3;
        codes.push(
          Math.min(255, Math.max(1, Math.round(r))),
          Math.min(255, Math.max(1, Math.round(g))),
          Math.min(255, Math.max(1, Math.round(b))),
          Math.min(255, Math.max(1, Math.round(a * 255)))
        );
      }
      if (codes.length >= 4096) {
        out += String.fromCharCode.apply(null, codes);
        codes.length = 0;
      }
    }
  }
  if (codes.length) out += String.fromCharCode.apply(null, codes);
  return out;
}

/** Bytes between neighbouring samples of a plane: its row is that many times wider than its pixels. */
export function pixelStrideOf(bytesPerRow: number, width: number) {
  'worklet';
  return Math.max(1, Math.round(bytesPerRow / Math.max(1, width)));
}
