/**
 * RF-024: image-based point tracker. Plain TypeScript (no RN/Skia) so it runs in the camera frame
 * worklet and under Jest. Every function carries 'worklet' because the frame runtime can only call those.
 */

export interface Grid {
  data: Uint8Array;
  w: number;
  h: number;
}

export interface TrackSlot {
  x: number;
  y: number;
  tpl: number[];
  lost: boolean;
}

/**
 * Tuning values. A function rather than module constants: the camera frame runtime only captures
 * what a worklet function references directly, and module constants (even in default parameters)
 * were missing there (ReferenceError on the phone).
 * grid: frame / 4 (540x720 -> 135x180). half: patch is (2*half+1) grid px = 52 frame px.
 * radius: search radius per step in grid px (doubled while lost). minTexture: mean abs gradient.
 */
export function trackerConfig() {
  'worklet';
  return { grid: 4, half: 6, radius: 10, minTexture: 5, lost: 0.35, reacquire: 0.55 };
}

/** Luma plane (rows `stride` bytes apart) -> grid, each cell the mean of a 2x2 sample. */
export function downsampleLuma(
  src: ArrayLike<number>,
  width: number,
  height: number,
  stride: number,
  factor: number = 4
): Grid {
  'worklet';
  const w = Math.floor(width / factor);
  const h = Math.floor(height / factor);
  const data = new Uint8Array(w * h);
  const o = Math.floor(factor / 2) - 1;
  for (let gy = 0; gy < h; gy++) {
    const r0 = (gy * factor + o) * stride + o;
    const r1 = r0 + stride;
    for (let gx = 0; gx < w; gx++) {
      const i = gx * factor;
      data[gy * w + gx] = (src[r0 + i] + src[r0 + i + 1] + src[r1 + i] + src[r1 + i + 1]) >> 2;
    }
  }
  return { data, w, h };
}

function inside(g: Grid, cx: number, cy: number, half: number) {
  'worklet';
  return cx - half >= 0 && cy - half >= 0 && cx + half < g.w && cy + half < g.h;
}

/** Mean absolute gradient over the patch: flat or smooth-ramp areas score ~0, edges and texture high. */
export function textureScore(g: Grid, cx: number, cy: number, half: number = 6): number {
  'worklet';
  if (!inside(g, cx, cy, half)) return 0;
  let sum = 0;
  let n = 0;
  for (let y = cy - half; y < cy + half; y++) {
    for (let x = cx - half; x < cx + half; x++) {
      const v = g.data[y * g.w + x];
      sum += Math.abs(v - g.data[y * g.w + x + 1]) + Math.abs(v - g.data[(y + 1) * g.w + x]);
      n += 2;
    }
  }
  return sum / n;
}

export function extractTemplate(
  g: Grid,
  cx: number,
  cy: number,
  half: number = 6
): number[] | null {
  'worklet';
  if (!inside(g, cx, cy, half)) return null;
  const tpl: number[] = [];
  for (let y = cy - half; y <= cy + half; y++) {
    for (let x = cx - half; x <= cx + half; x++) tpl.push(g.data[y * g.w + x]);
  }
  return tpl;
}

/** Best SAD match of `tpl` within `radius` of (lx, ly). quality 1 = identical, <= 0 = unrelated. */
export function track(
  tpl: number[],
  g: Grid,
  lx: number,
  ly: number,
  radius: number = 10,
  half: number = 6
) {
  'worklet';
  const side = 2 * half + 1;
  const n = side * side;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += tpl[i];
  mean /= n;
  let contrast = 0;
  for (let i = 0; i < n; i++) contrast += Math.abs(tpl[i] - mean);
  contrast /= n;

  let best = Infinity;
  let bx = lx;
  let by = ly;
  const x0 = Math.max(half, lx - radius);
  const x1 = Math.min(g.w - 1 - half, lx + radius);
  const y0 = Math.max(half, ly - radius);
  const y1 = Math.min(g.h - 1 - half, ly + radius);
  for (let cy = y0; cy <= y1; cy++) {
    for (let cx = x0; cx <= x1; cx++) {
      let sad = 0;
      for (let j = 0; j < side && sad < best; j++) {
        const row = (cy - half + j) * g.w + cx - half;
        const t = j * side;
        for (let i = 0; i < side; i++) sad += Math.abs(g.data[row + i] - tpl[t + i]);
      }
      if (sad < best) {
        best = sad;
        bx = cx;
        by = cy;
      }
    }
  }
  // shortcut: plain SAD, no brightness normalisation or sub-pixel; upgrade if exposure changes break it.
  const quality = contrast < 1 || best === Infinity ? 0 : Math.max(0, 1 - best / n / contrast);
  return { x: bx, y: by, quality };
}

/** One tracking step with hysteresis: lost below `lost`, found again above `reacquire`. */
export function stepSlot(slot: TrackSlot, g: Grid): { slot: TrackSlot; quality: number } {
  'worklet';
  const c = trackerConfig();
  const r = track(slot.tpl, g, slot.x, slot.y, slot.lost ? c.radius * 2 : c.radius, c.half);
  const ok = r.quality >= (slot.lost ? c.reacquire : c.lost);
  return {
    slot: ok
      ? { x: r.x, y: r.y, tpl: slot.tpl, lost: false }
      : { x: slot.x, y: slot.y, tpl: slot.tpl, lost: true },
    quality: r.quality,
  };
}
