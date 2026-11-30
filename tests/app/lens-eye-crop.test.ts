import { CROP_H, CROP_W, cropEyes, pixelStrideOf } from '../../src/app/screens/camera/lensEyeCrop';

/** A 100x80 frame: grey on the left half, white on the right; neutral chroma, interleaved like Android. */
function frame() {
  const w = 100;
  const h = 80;
  const y = new Uint8Array(w * h);
  for (let r = 0; r < h; r += 1) for (let c = 0; c < w; c += 1) y[r * w + c] = c < 50 ? 100 : 250;
  const uv = new Uint8Array(w * (h / 2)).fill(128);
  return {
    info: { w, h, turn: 0, mirrored: false },
    y: { data: y, bytesPerRow: w, pixelStride: 1 },
    u: { data: uv, bytesPerRow: w, pixelStride: 2 },
    v: { data: uv, bytesPerRow: w, pixelStride: 2 },
  };
}

function at(s: string, eye: number, i: number, j: number) {
  const k = (eye * CROP_W * CROP_H + j * CROP_W + i) * 4;
  return [0, 1, 2, 3].map((n) => s.charCodeAt(k + n));
}

describe('lens eye crop', () => {
  const f = frame();
  const spots = { ax: 0.75, ay: 0.5, bx: 0.25, by: 0.5, ew: 0.1, mirrored: false };

  it('cuts both eyes as RGBA, the left one on screen first', () => {
    const s = cropEyes(f.y, f.u, f.v, f.info, spots);
    expect(s.length).toBe(2 * CROP_W * CROP_H * 4);
    const mid = [CROP_W / 2, CROP_H / 2] as const;
    expect(at(s, 0, ...mid).slice(0, 3)).toEqual([100, 100, 100]);
    expect(at(s, 1, ...mid).slice(0, 3)).toEqual([250, 250, 250]);
  });

  it('is opaque in the middle, see-through at the corners, and never has a 0 byte', () => {
    const s = cropEyes(f.y, f.u, f.v, f.info, spots);
    expect(at(s, 0, CROP_W / 2, CROP_H / 2)[3]).toBe(255);
    expect(at(s, 0, 0, 0)[3]).toBe(1);
    expect(s.includes('\0')).toBe(false);
  });

  it('follows the preview mirror', () => {
    const s = cropEyes(f.y, f.u, f.v, f.info, { ...spots, ax: 0.25, bx: 0.4, mirrored: true });
    // Mirrored, 0.25 on screen is 0.75 in the frame: the white side.
    expect(at(s, 0, CROP_W / 2, CROP_H / 2)[0]).toBe(250);
  });

  it('reads the chroma stride from the row width', () => {
    expect(pixelStrideOf(100, 50)).toBe(2);
    expect(pixelStrideOf(52, 50)).toBe(1);
  });
});
