/**
 * RF-071: Stereoscopic photo detection via filename patterns and aspect ratio heuristics.
 * Matches common stereo formats: side-by-side, anaglyph, interlaced.
 */

export interface StereoscopicInfo {
  isStereoscopic: boolean;
  format?: 'side-by-side' | 'anaglyph' | 'interlaced' | 'over-under';
}

const STEREO_KEYWORDS = /stereo|3d|side-by-side|anaglyph|interlaced|cross-eye|parallel/i;

export function detectStereoscopicFromUri(uri: string): StereoscopicInfo {
  const filename = uri.split('/').pop()?.toLowerCase() || '';

  // Keyword-based detection
  if (STEREO_KEYWORDS.test(filename)) {
    if (/anaglyph/.test(filename)) {
      return { isStereoscopic: true, format: 'anaglyph' };
    }
    if (/side|parallel|cross/.test(filename)) {
      return { isStereoscopic: true, format: 'side-by-side' };
    }
    if (/interlaced|interleaved/.test(filename)) {
      return { isStereoscopic: true, format: 'interlaced' };
    }
    return { isStereoscopic: true, format: 'side-by-side' };
  }

  return { isStereoscopic: false };
}

/**
 * Two eyes side by side are twice as wide as one eye: eyes from 1:1 to 16:9 give 2 to 3.56. Over-under
 * (portrait eyes stacked, 9:16 to 1:1) gives 0.28 to 0.5. Plain shape cannot tell these from a
 * panorama, so a caller offering "Ver em 3D" must also check `looksLikeStereoPair` on the two views.
 */
export function detectStereoscopicFromDimensions(width: number, height: number): StereoscopicInfo {
  const aspect = width / height;
  if (aspect >= 1.9 && aspect <= 3.7) return { isStereoscopic: true, format: 'side-by-side' };
  if (aspect >= 0.26 && aspect <= 0.55) return { isStereoscopic: true, format: 'over-under' };
  return { isStereoscopic: false };
}

/** Greyscale thumbnails (0..255, same length) of the two views: two eyes of one scene barely differ. */
export function looksLikeStereoPair(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff += Math.abs(a[i] - b[i]);
  return diff / a.length / 255 < 0.12;
}

/** The device tilt, in degrees, that takes the view all the way from one eye to the other. */
const FULL_TILT_DEG = 15;

/** RF-071: how far between the left (0) and right (1) eye the view is, for a sideways tilt. */
export function eyeMix(tiltDeg: number): number {
  return Math.max(0, Math.min(1, 0.5 + tiltDeg / (2 * FULL_TILT_DEG)));
}

/** The same swing with no sensor, `ms` into it: slow, or it looks like a flicker. */
export function autoEyeMix(ms: number): number {
  return 0.5 + 0.5 * Math.sin(ms / 500);
}

/** Which part of the picture holds each eye. Null for a format that has no two separate views. */
export function eyeRects(format: StereoscopicInfo['format'], width: number, height: number) {
  if (format === 'side-by-side') {
    const w = Math.floor(width / 2);
    return { left: { x: 0, y: 0, w, h: height }, right: { x: w, y: 0, w, h: height } };
  }
  if (format === 'over-under') {
    const h = Math.floor(height / 2);
    return { left: { x: 0, y: 0, w: width, h }, right: { x: 0, y: h, w: width, h } };
  }
  return null;
}
