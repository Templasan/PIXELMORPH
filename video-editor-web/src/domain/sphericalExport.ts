import { clipMedia, type Track } from './Track';

/** RF-021: the 360 output keeps the whole equirectangular picture, so it is 2:1. */
export const SPHERE_FRAME = { width: 1920, height: 960, cover: true } as const;

/**
 * RF-021: the export is a 360 video when its picture comes only from clips in "Vídeo 360" mode
 * (not "Recorte plano"). Any ordinary clip or still in the mix makes it flat, and so it is not marked.
 */
export function is360Export(tracks: readonly Track[]): boolean {
  const picture = tracks
    .filter((t) => t.visible && t.kind !== 'audio')
    .flatMap((t) => t.clips.map((c) => ({ c, media: clipMedia(t, c) })))
    .filter((x) => x.media === 'video' || x.media === 'image');
  return picture.length > 0 && picture.every((x) => x.media === 'video' && !!x.c.spherical && !x.c.sphericalFlat);
}
