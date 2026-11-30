import type { BasicAdjustments } from '@modules/photo-editor';

/** A preset scaled by the intensity slider (0..100); the same look the editor receives after capture. */
export function scaleAdjustments(a: BasicAdjustments, intensity: number): BasicAdjustments {
  const k = intensity / 100;
  return {
    temperatura: a.temperatura * k,
    tint: a.tint * k,
    matiz: a.matiz * k,
    saturacao: a.saturacao * k,
    luminosidade: a.luminosidade * k,
    vibracao: a.vibracao * k,
    exposicao: a.exposicao * k,
  };
}

export interface FrameInfo {
  w: number;
  h: number;
  /** Degrees to turn the buffer upright: -90 for orientation 'right', 90 'left', 180 'down'. */
  turn: number;
  mirrored: boolean;
}

/** Buffer pixel space -> canvas, contained and centred (Skia transform list, outermost first). */
export function frameTransform(info: FrameInfo, canvasW: number, canvasH: number) {
  'worklet';
  const swap = Math.abs(info.turn) === 90;
  const rw = swap ? info.h : info.w;
  const rh = swap ? info.w : info.h;
  const s = Math.min(canvasW / rw, canvasH / rh);
  return [
    { translateX: canvasW / 2 },
    { translateY: canvasH / 2 },
    { scale: s },
    { scaleX: info.mirrored ? -1 : 1 },
    { rotate: (info.turn * Math.PI) / 180 },
    { translateX: -info.w / 2 },
    { translateY: -info.h / 2 },
  ];
}

/** Buffer pixel -> 0..1 in the upright (rotated, mirrored) picture; the inverse of frameTransform. */
export function bufferToUpright(info: FrameInfo, bx: number, by: number) {
  'worklet';
  const swap = Math.abs(info.turn) === 90;
  const rw = swap ? info.h : info.w;
  const rh = swap ? info.w : info.h;
  const a = (info.turn * Math.PI) / 180;
  const qx = bx - info.w / 2;
  const qy = by - info.h / 2;
  let x = qx * Math.cos(a) - qy * Math.sin(a);
  const y = qx * Math.sin(a) + qy * Math.cos(a);
  if (info.mirrored) x = -x;
  return { u: (x + rw / 2) / rw, v: (y + rh / 2) / rh };
}

export function uprightToBuffer(info: FrameInfo, u: number, v: number) {
  'worklet';
  const swap = Math.abs(info.turn) === 90;
  const rw = swap ? info.h : info.w;
  const rh = swap ? info.w : info.h;
  const a = (info.turn * Math.PI) / 180;
  let x = u * rw - rw / 2;
  const y = v * rh - rh / 2;
  if (info.mirrored) x = -x;
  return {
    x: x * Math.cos(a) + y * Math.sin(a) + info.w / 2,
    y: -x * Math.sin(a) + y * Math.cos(a) + info.h / 2,
  };
}
