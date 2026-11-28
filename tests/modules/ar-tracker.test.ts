import {
  downsampleLuma,
  extractTemplate,
  stepSlot,
  textureScore,
  track,
  type Grid,
} from '../../src/modules/camera/ar/tracker';
import { runTracking } from '../../src/app/screens/camera/arFrameTracking';
import {
  bufferToUpright,
  frameTransform,
  uprightToBuffer,
} from '../../src/app/screens/camera/liveFilterMath';

/** Smoothed deterministic noise, shifted by (dx, dy). */
function noise(w: number, h: number, dx = 0, dy = 0): Grid {
  const raw = (x: number, y: number) => {
    let s = (x * 73856093) ^ (y * 19349663);
    s = Math.imul(s ^ (s >>> 13), 1274126177);
    return ((s ^ (s >>> 16)) >>> 0) % 256;
  };
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = x - dx;
      const sy = y - dy;
      data[y * w + x] = (raw(sx, sy) + raw(sx + 1, sy) + raw(sx, sy + 1)) / 3;
    }
  return { data, w, h };
}

describe('AR tracker', () => {
  it('tracks a textured patch shifted by (dx, dy)', () => {
    const a = noise(135, 180);
    const tpl = extractTemplate(a, 60, 80)!;
    const b = noise(135, 180, 5, -4);
    const r = track(tpl, b, 60, 80);
    expect(Math.abs(r.x - 65)).toBeLessThanOrEqual(1);
    expect(Math.abs(r.y - 76)).toBeLessThanOrEqual(1);
    expect(r.quality).toBeGreaterThan(0.6);
  });

  it('rejects flat and smooth-ramp patches', () => {
    const flat: Grid = { data: new Uint8Array(100 * 100).fill(120), w: 100, h: 100 };
    expect(textureScore(flat, 50, 50)).toBeLessThan(5);
    expect(textureScore(noise(100, 100), 50, 50)).toBeGreaterThan(5);
  });

  it('reports lost on a jump beyond the radius and finds it again', () => {
    const a = noise(135, 180);
    let slot = { x: 60, y: 80, tpl: extractTemplate(a, 60, 80)!, lost: false };
    slot = stepSlot(slot, noise(135, 180, 40, 0)).slot;
    expect(slot.lost).toBe(true);
    slot = stepSlot(slot, noise(135, 180, 14, 3)).slot;
    expect(slot.lost).toBe(false);
    expect(Math.abs(slot.x - 74)).toBeLessThanOrEqual(1);
  });

  it('downsamples with stride and maps frame coordinates both ways', () => {
    const src = new Uint8Array(16 * 8).map((_, i) => i % 16);
    const g = downsampleLuma(src, 12, 8, 16, 4);
    expect([g.w, g.h]).toEqual([3, 2]);
    for (const info of [
      { w: 540, h: 720, turn: -90, mirrored: false },
      { w: 540, h: 720, turn: 90, mirrored: true },
      { w: 540, h: 720, turn: 0, mirrored: false },
    ]) {
      const p = uprightToBuffer(info, 0.3, 0.7);
      const q = bufferToUpright(info, p.x, p.y);
      expect(q.u).toBeCloseTo(0.3);
      expect(q.v).toBeCloseTo(0.7);
    }
    // the upright centre is the buffer centre, as frameTransform centres it
    expect(frameTransform({ w: 540, h: 720, turn: -90, mirrored: false }, 100, 100)).toHaveLength(
      7
    );
    const c = uprightToBuffer({ w: 540, h: 720, turn: -90, mirrored: false }, 0.5, 0.5);
    expect([c.x, c.y]).toEqual([270, 360]);
  });

  it('places, tracks and rejects through runTracking', () => {
    const info = { w: 540, h: 720, turn: 0, mirrored: false };
    const luma = (dx: number) => {
      const g = noise(540, 720, dx, 0);
      return g.data;
    };
    const wanted = [{ id: 'a', nonce: 1, u: 0.5, v: 0.5 }];
    const first = runTracking(luma(0), 540, 720, 540, info, wanted, []);
    expect(first.out.results[0].state).toBe('tracking');
    expect(first.out.centre).toBe(true);
    const next = runTracking(luma(8), 540, 720, 540, info, wanted, first.slots);
    expect(next.out.results[0].u).toBeCloseTo(0.5 + 8 / 540, 1);
    const flat = new Uint8Array(540 * 720).fill(90);
    const rej = runTracking(flat, 540, 720, 540, info, wanted, []);
    expect(rej.out.results[0].state).toBe('rejected');
    expect(rej.out.centre).toBe(false);
  });
});
