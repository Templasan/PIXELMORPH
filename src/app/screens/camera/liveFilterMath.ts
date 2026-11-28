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
