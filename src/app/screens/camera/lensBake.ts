import * as FileSystem from 'expo-file-system/legacy';
import { FilterMode, MipmapMode, Skia } from '@shopify/react-native-skia';
import { encodeImage } from '@modules/export';
import { fitLongEdgeOf } from '../photo-editor/resolution';
import { loadFullImage } from '../photo-editor/photoProxySkia';
import type { LensShot } from './useAlligatorLens';

/** The baked photo is made this size at most: a 20 MP decode plus a full-size surface is too much for a weak phone. */
const BAKED_LONG_EDGE = 3000;

/**
 * Lays the lens (a PNG of the GL view over the preview) onto a photo: the JPEG is turned upright
 * (Skia ignores its EXIF tag), the overlay is stretched over it (the view covers the same picture)
 * and flipped when the preview was mirrored and the photo is not (the head wears the user's eyes
 * in the GL view already), and the result is a new upright JPEG. Returns null when a picture cannot be decoded; the caller then keeps the plain photo.
 */
export async function bakeLens(
  uri: string,
  orientation: 'up' | 'right' | 'down' | 'left',
  photoMirrored: boolean,
  shot: LensShot,
  previewMirrored: boolean
): Promise<{ uri: string; width: number; height: number } | null> {
  const src = await loadFullImage(uri);
  if (!src) return null;
  const overlay = await loadFullImage(shot.uri);
  if (!overlay) {
    src.dispose();
    return null;
  }
  try {
    // 'right' = the pixels are rotated +90 degrees from upright, so they turn back by -90.
    const turn = { up: 0, right: -90, down: 180, left: 90 }[orientation];
    const swap = Math.abs(turn) === 90;
    const upW = swap ? src.height() : src.width();
    const upH = swap ? src.width() : src.height();
    const { width, height } = fitLongEdgeOf(upW, upH, BAKED_LONG_EDGE);
    const surface = Skia.Surface.Make(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.save();
    canvas.translate(width / 2, height / 2);
    canvas.scale(width / upW, width / upW);
    canvas.rotate(turn, 0, 0);
    canvas.drawImageRectOptions(
      src,
      Skia.XYWHRect(0, 0, src.width(), src.height()),
      Skia.XYWHRect(-src.width() / 2, -src.height() / 2, src.width(), src.height()),
      FilterMode.Linear,
      MipmapMode.Linear
    );
    canvas.restore();
    const flip = previewMirrored !== photoMirrored;
    canvas.save();
    if (flip) {
      canvas.translate(width, 0);
      canvas.scale(-1, 1);
    }
    canvas.drawImageRectOptions(
      overlay,
      Skia.XYWHRect(0, 0, overlay.width(), overlay.height()),
      Skia.XYWHRect(0, 0, width, height),
      FilterMode.Linear,
      MipmapMode.None
    );
    canvas.restore();
    surface.flush();
    const image = surface.makeImageSnapshot();
    try {
      const out = `${FileSystem.cacheDirectory}lens_${Date.now()}.jpg`;
      await FileSystem.writeAsStringAsync(out, encodeImage(image, 'JPEG', 92).base64, {
        encoding: FileSystem.EncodingType.Base64,
      });
      return { uri: out, width, height };
    } finally {
      image.dispose();
    }
  } finally {
    src.dispose();
    overlay.dispose();
  }
}
