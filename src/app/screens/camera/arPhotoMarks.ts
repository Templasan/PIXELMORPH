// Where the AR anchors go on a photo taken in AR mode. Pure (no Skia) so Jest can run it.
import type { ARAnchor } from '@modules/camera/ar';
import type { TrackResult } from './arFrameTracking';

/** Size of an anchor on screen at scale 1, in dp (as ARAnchorsLayer draws it). */
export const AR_BASE_SIZE = 56;

/** One anchor as drawn on the photo: centre in 0..1 of the upright photo, size as a share of its width. */
export interface ArMark {
  type: ARAnchor['type'];
  u: number;
  v: number;
  size: number;
  rotation: number;
  color: string;
  text?: string;
}

/**
 * The anchors seen at the shutter press. With the tracker on, an anchor is where the tracker
 * last saw it, and one that is lost is left out (its place is stale). Without the tracker the
 * anchors sit where they were placed on the screen. The picture is the full screen width and
 * `frameTop`..`frameTop + frameH` of its height (dp). `flip`: the photo is the mirror of the preview.
 */
export function arPhotoMarks(
  anchors: ARAnchor[],
  results: TrackResult[] | undefined,
  trackingOff: boolean,
  screen: { width: number; frameTop: number; frameH: number; height: number },
  flip: boolean
): ArMark[] {
  const marks: ArMark[] = [];
  for (const a of anchors) {
    if (!a.visible) continue;
    let u: number;
    let v: number;
    if (trackingOff) {
      u = a.x;
      v = (a.y * screen.height - screen.frameTop) / screen.frameH;
    } else {
      const t = results?.find((r) => r.id === a.id && r.nonce === a.nonce);
      if (!t || t.state !== 'tracking') continue;
      u = t.u;
      v = t.v;
    }
    if (u < 0 || u > 1 || v < 0 || v > 1) continue;
    marks.push({
      type: a.type,
      u: flip ? 1 - u : u,
      v,
      size: (AR_BASE_SIZE * a.scale) / screen.width,
      rotation: flip ? -a.rotation : a.rotation,
      color: a.color,
      text: a.type === 'text' ? (a.text ?? 'Texto') : undefined,
    });
  }
  return marks;
}
