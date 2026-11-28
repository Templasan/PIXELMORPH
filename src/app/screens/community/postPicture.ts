import { encodeImage } from '@modules/export';
import { downscaleToLongEdge, loadFullImage } from '../photo-editor/photoProxySkia';

/** A community post's two JPEGs (base64): the picture at 1280 px and the feed's thumb at 480 px. */
export async function postPicturesOf(uri: string) {
  // A missing source file never settles in Skia.Data.fromURI; without a timeout the sheet stays on "Publicando…".
  const image = await Promise.race([
    loadFullImage(uri),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
  ]);
  if (!image) throw new Error('Não foi possível abrir esta foto.');
  try {
    const big = downscaleToLongEdge(image, 1280);
    const small = downscaleToLongEdge(image, 480);
    const result = {
      image: encodeImage(big, 'JPEG', 85).base64,
      thumb: encodeImage(small, 'JPEG', 75).base64,
      width: big.width(),
      height: big.height(),
    };
    if (!result.image || !result.thumb) throw new Error('Não foi possível preparar a foto.');
    if (big !== image) big.dispose();
    if (small !== image) small.dispose();
    return result;
  } finally {
    image.dispose();
  }
}
