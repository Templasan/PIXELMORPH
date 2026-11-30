import * as FileSystem from 'expo-file-system/legacy';
import { encodeImage } from '@modules/export';
import { downscaleToLongEdge, loadFullImage } from '../photo-editor/photoProxySkia';

/** The project's picture could not be read (missing file, decode timeout or empty encode). */
export class PictureUnreadableError extends Error {}

/** A community post's two JPEGs (base64): the picture at 1280 px and the feed's thumb at 480 px. */
export async function postPicturesOf(uri: string) {
  // A missing file fails at once; Skia.Data.fromURI never settles on one, so the timeout is only a backstop.
  const info = await FileSystem.getInfoAsync(uri).catch(() => null);
  if (info && !info.exists) throw new PictureUnreadableError('missing source file');
  const image = await Promise.race([
    loadFullImage(uri),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
  ]);
  if (!image) throw new PictureUnreadableError('decode failed or timed out');
  try {
    const big = downscaleToLongEdge(image, 1280);
    const small = downscaleToLongEdge(image, 480);
    const result = {
      image: encodeImage(big, 'JPEG', 85).base64,
      thumb: encodeImage(small, 'JPEG', 75).base64,
      width: big.width(),
      height: big.height(),
    };
    if (!result.image || !result.thumb) throw new PictureUnreadableError('empty encode');
    if (big !== image) big.dispose();
    if (small !== image) small.dispose();
    return result;
  } finally {
    image.dispose();
  }
}
