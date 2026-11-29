import {
  autoEyeMix,
  detectStereoscopicFromDimensions,
  eyeMix,
  eyeRects,
  looksLikeStereoPair,
} from '../src/domain/stereoscopic/StereoscopicDetection';

describe('stereo view', () => {
  it('a level device sits between the eyes, and a full tilt reaches each one', () => {
    expect(eyeMix(0)).toBe(0.5);
    expect(eyeMix(-15)).toBe(0);
    expect(eyeMix(15)).toBe(1);
    expect(eyeMix(90)).toBe(1);
  });

  it('the automatic swing stays between the eyes', () => {
    for (let ms = 0; ms < 5000; ms += 137) {
      expect(autoEyeMix(ms)).toBeGreaterThanOrEqual(0);
      expect(autoEyeMix(ms)).toBeLessThanOrEqual(1);
    }
  });

  it('splits each format into its two views, and refuses one with no separate views', () => {
    expect(eyeRects('side-by-side', 2000, 1000)).toEqual({
      left: { x: 0, y: 0, w: 1000, h: 1000 },
      right: { x: 1000, y: 0, w: 1000, h: 1000 },
    });
    expect(eyeRects('over-under', 1000, 2000)!.right.y).toBe(1000);
    expect(eyeRects('anaglyph', 1000, 1000)).toBeNull();
  });

  it('recognises camera side-by-side and over-under shapes, not ordinary photos', () => {
    expect(detectStereoscopicFromDimensions(2000, 1000).format).toBe('side-by-side');
    expect(detectStereoscopicFromDimensions(3200, 1200).format).toBe('side-by-side'); // 4:3 eyes
    expect(detectStereoscopicFromDimensions(3200, 900).format).toBe('side-by-side'); // 16:9 eyes
    expect(detectStereoscopicFromDimensions(1500, 4000).format).toBe('over-under'); // 3:4 eyes stacked
    expect(detectStereoscopicFromDimensions(1000, 2000).format).toBe('over-under');
    expect(detectStereoscopicFromDimensions(4000, 3000).isStereoscopic).toBe(false);
    expect(detectStereoscopicFromDimensions(1080, 1920).isStereoscopic).toBe(false);
    expect(detectStereoscopicFromDimensions(5000, 1000).isStereoscopic).toBe(false);
  });

  it('two views of one scene pass, two different halves of a panorama do not', () => {
    const a = Array.from({ length: 576 }, (_, i) => (i * 7) % 256);
    const eye = a.map((v) => Math.min(255, v + 6));
    const other = a.map((v) => 255 - v);
    expect(looksLikeStereoPair(a, eye)).toBe(true);
    expect(looksLikeStereoPair(a, other)).toBe(false);
    expect(looksLikeStereoPair([], [])).toBe(false);
  });
});
