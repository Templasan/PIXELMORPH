import * as FileSystem from 'expo-file-system/legacy';
import {
  BlurStyle,
  FilterMode,
  MipmapMode,
  Skia,
  matchFont,
  type SkCanvas,
} from '@shopify/react-native-skia';
import { encodeImage } from '@modules/export';
import { fitLongEdgeOf } from '../photo-editor/resolution';
import { loadFullImage } from '../photo-editor/photoProxySkia';
import type { LensShot } from './useAlligatorLens';
import type { ArMark } from './arPhotoMarks';

/** The baked photo is made this size at most: a 20 MP decode plus a full-size surface is too much for a weak phone. */
const BAKED_LONG_EDGE = 3000;

/**
 * Turns a camera JPEG upright (Skia ignores its EXIF tag), lets `draw` paint over it in the upright
 * picture's pixels, and saves the result as a new upright JPEG. Returns null when the photo cannot
 * be decoded; the caller then keeps the plain photo.
 */
async function bakeOver(
  uri: string,
  orientation: 'up' | 'right' | 'down' | 'left',
  draw: (canvas: SkCanvas, width: number, height: number) => void
): Promise<{ uri: string; width: number; height: number } | null> {
  const src = await loadFullImage(uri);
  if (!src) return null;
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
    draw(canvas, width, height);
    surface.flush();
    const image = surface.makeImageSnapshot();
    try {
      const out = `${FileSystem.cacheDirectory}baked_${Date.now()}.jpg`;
      await FileSystem.writeAsStringAsync(out, encodeImage(image, 'JPEG', 92).base64, {
        encoding: FileSystem.EncodingType.Base64,
      });
      return { uri: out, width, height };
    } finally {
      image.dispose();
    }
  } finally {
    src.dispose();
  }
}

/**
 * Lays the lens (a PNG of the GL view over the preview) onto a photo: the overlay is stretched over
 * it (the view covers the same picture) and flipped when the preview was mirrored and the photo is
 * not (the head wears the user's eyes in the GL view already).
 */
export async function bakeLens(
  uri: string,
  orientation: 'up' | 'right' | 'down' | 'left',
  photoMirrored: boolean,
  shot: LensShot,
  previewMirrored: boolean
): Promise<{ uri: string; width: number; height: number } | null> {
  const overlay = await loadFullImage(shot.uri);
  if (!overlay) return null;
  try {
    return await bakeOver(uri, orientation, (canvas, width, height) => {
      canvas.save();
      if (previewMirrored !== photoMirrored) {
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
    });
  } finally {
    overlay.dispose();
  }
}

/** Draws the AR anchors seen at the shutter press onto a photo, as the preview shows them. */
export function bakeArMarks(
  uri: string,
  orientation: 'up' | 'right' | 'down' | 'left',
  marks: ArMark[]
): Promise<{ uri: string; width: number; height: number } | null> {
  return bakeOver(uri, orientation, (canvas, width, height) => {
    for (const m of marks) {
      const size = m.size * width;
      const paint = Skia.Paint();
      paint.setAntiAlias(true);
      paint.setColor(Skia.Color(m.color));
      canvas.save();
      canvas.translate(m.u * width, m.v * height);
      canvas.rotate(m.rotation, 0, 0);
      if (m.type === 'text') {
        const fontSize = size / 2.5;
        const font = matchFont({ fontFamily: 'sans-serif', fontSize, fontWeight: 'bold' });
        const text = m.text ?? '';
        const w = font.measureText(text).width;
        const shadow = Skia.Paint();
        shadow.setColor(Skia.Color('rgba(0,0,0,0.6)'));
        shadow.setMaskFilter(Skia.MaskFilter.MakeBlur(BlurStyle.Normal, fontSize / 8, false));
        canvas.drawText(text, -w / 2, fontSize / 3, shadow, font);
        canvas.drawText(text, -w / 2, fontSize / 3, paint, font);
      } else {
        paint.setAlphaf(0.9);
        if (m.type === 'circle') canvas.drawCircle(0, 0, size / 2, paint);
        else if (m.type === 'square')
          canvas.drawRect(Skia.XYWHRect(-size / 2, -size / 2, size, size), paint);
        else {
          const path = Skia.Path.Make();
          path.moveTo(0, -size / 2);
          path.lineTo(size / 2, size / 2);
          path.lineTo(-size / 2, size / 2);
          path.close();
          canvas.drawPath(path, paint);
        }
      }
      canvas.restore();
    }
  });
}
