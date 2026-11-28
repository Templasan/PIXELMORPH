import {
  downsampleLuma,
  extractTemplate,
  stepSlot,
  textureScore,
  GRID_FACTOR,
  MIN_TEXTURE,
  PATCH_HALF,
  type TrackSlot,
} from '@modules/camera/ar/tracker';
import { bufferToUpright, uprightToBuffer, type FrameInfo } from './liveFilterMath';

/** What the UI wants tracked: a placement (nonce changes on every re-place) at upright u,v. */
export interface Wanted {
  id: string;
  nonce: number;
  u: number;
  v: number;
}
export type Slot = TrackSlot & { id: string; nonce: number };
export interface TrackResult {
  id: string;
  nonce: number;
  u: number;
  v: number;
  state: 'tracking' | 'lost' | 'rejected';
}
export interface TrackOutput {
  results: TrackResult[];
  /** The picture centre has enough texture to anchor on (drives the reticle). */
  centre: boolean;
}

/** Pure per-frame step: reconcile slots with `wanted`, track them, report upright positions. */
export function runTracking(
  luma: ArrayLike<number>,
  width: number,
  height: number,
  stride: number,
  info: FrameInfo,
  wanted: Wanted[],
  slots: Slot[]
): { slots: Slot[]; out: TrackOutput } {
  'worklet';
  const g = downsampleLuma(luma, width, height, stride);
  const nextSlots: Slot[] = [];
  const results: TrackResult[] = [];
  for (const w of wanted) {
    const old = slots.find((s) => s.id === w.id && s.nonce === w.nonce);
    let slot: Slot | null = null;
    let state: TrackResult['state'];
    if (old) {
      const r = stepSlot(old, g);
      slot = { ...r.slot, id: w.id, nonce: w.nonce };
      state = slot.lost ? 'lost' : 'tracking';
    } else {
      const p = uprightToBuffer(info, w.u, w.v);
      const gx = Math.round(p.x / GRID_FACTOR);
      const gy = Math.round(p.y / GRID_FACTOR);
      const tpl =
        textureScore(g, gx, gy, PATCH_HALF) >= MIN_TEXTURE
          ? extractTemplate(g, gx, gy, PATCH_HALF)
          : null;
      if (tpl) slot = { id: w.id, nonce: w.nonce, x: gx, y: gy, tpl, lost: false };
      state = tpl ? 'tracking' : 'rejected';
    }
    if (slot) nextSlots.push(slot);
    const q = slot ? bufferToUpright(info, slot.x * GRID_FACTOR, slot.y * GRID_FACTOR) : w;
    results.push({ id: w.id, nonce: w.nonce, u: q.u, v: q.v, state });
  }
  const c = uprightToBuffer(info, 0.5, 0.5);
  const centre =
    textureScore(g, Math.round(c.x / GRID_FACTOR), Math.round(c.y / GRID_FACTOR), PATCH_HALF) >=
    MIN_TEXTURE;
  return { slots: nextSlots, out: { results, centre } };
}
