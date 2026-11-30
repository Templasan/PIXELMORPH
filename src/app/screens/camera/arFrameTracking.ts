import {
  downsampleLuma,
  extractTemplate,
  stepSlot,
  textureScore,
  trackerConfig,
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
  const c = trackerConfig();
  const f = c.grid;
  const g = downsampleLuma(luma, width, height, stride, f);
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
      const gx = Math.round(p.x / f);
      const gy = Math.round(p.y / f);
      const tpl =
        textureScore(g, gx, gy, c.half) >= c.minTexture ? extractTemplate(g, gx, gy, c.half) : null;
      if (tpl) slot = { id: w.id, nonce: w.nonce, x: gx, y: gy, tpl, lost: false };
      state = tpl ? 'tracking' : 'rejected';
    }
    if (slot) nextSlots.push(slot);
    const q = slot ? bufferToUpright(info, slot.x * f, slot.y * f) : w;
    results.push({ id: w.id, nonce: w.nonce, u: q.u, v: q.v, state });
  }
  const mid = uprightToBuffer(info, 0.5, 0.5);
  const centre =
    textureScore(g, Math.round(mid.x / f), Math.round(mid.y / f), c.half) >= c.minTexture;
  return { slots: nextSlots, out: { results, centre } };
}
