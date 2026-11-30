import { GLView } from 'expo-gl';
import * as FileSystem from 'expo-file-system/legacy';
import { AlphaType, ColorType, ImageFormat, Skia } from '@shopify/react-native-skia';
import { overlayLensVideo, probeVideo } from '../../../../modules/pixelmorph-video-export/src';
import { createAlligatorScene } from './alligatorScene';
import { eyesAt, poseAt, videoWindow, type LensTrack } from './lensTrack';

/** Head frames per second laid over the video: half the camera's 30, as smooth as the live head. */
const FPS = 15;
/** Width of a head frame; Media3 scales it to the video. */
const FRAME_W = 540;

const plainPath = (uri: string) => uri.replace(/^file:\/\//, '');

/**
 * The alligator lens on a recorded video: the head of each moment (from the track kept while
 * recording) is drawn offscreen into a transparent PNG, and the native exporter lays the PNGs over
 * the video. `onProgress` goes 0..1 while the frames are drawn; the native part reports nothing.
 */
export async function renderLensVideo(
  videoUri: string,
  track: LensTrack,
  onProgress: (share: number) => void
): Promise<{ uri: string; width: number; height: number }> {
  const info = await probeVideo(videoUri);
  if (!info) throw new Error('lens video: unreadable recording');
  const turned = info.rotation % 180 !== 0;
  const width = turned ? info.height : info.width;
  const height = turned ? info.width : info.height;
  // The head is drawn over the whole detector picture (what the poses refer to) and the part the
  // video shows is kept: the A11 records 9:16 even when asked for 3:4.
  const w = FRAME_W;
  const h = Math.round((FRAME_W * height) / width);
  const view = videoWindow(track.aspect, w, h);
  const count = Math.max(1, Math.ceil((info.durationMs * FPS) / 1000));
  const dir = `${FileSystem.cacheDirectory}lens_video_${Date.now()}/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  try {
    const gl = await GLView.createContextAsync();
    try {
      const scene = await createAlligatorScene(gl, view.w, view.h, true);
      try {
        const upright = new Uint8Array(w * h * 4);
        const row = w * 4;
        const sceneRow = view.w * 4;
        let shownEyes: Uint8Array | null | undefined;
        for (let i = 0; i < count; i += 1) {
          const t = (i * 1000) / FPS;
          const pose = poseAt(track.poses, t);
          // No face then: no file, the native overlay shows nothing for that frame.
          if (!pose) continue;
          const eyes = pose.ew > 0 ? eyesAt(track.eyes, t) : null;
          if (eyes !== shownEyes) {
            scene.setEyes(eyes);
            shownEyes = eyes;
          }
          const pixels = scene.renderPixels(pose);
          // GL hands rows bottom first; keep the video's window of each row.
          for (let y = 0; y < h; y += 1) {
            const from = (view.h - 1 - (view.y + y)) * sceneRow + view.x * 4;
            upright.set(pixels.subarray(from, from + row), y * row);
          }
          const image = Skia.Image.MakeImage(
            { width: w, height: h, colorType: ColorType.RGBA_8888, alphaType: AlphaType.Premul },
            Skia.Data.fromBytes(upright),
            row
          );
          if (!image) throw new Error('lens video: frame not encodable');
          const png = image.encodeToBase64(ImageFormat.PNG);
          image.dispose();
          await FileSystem.writeAsStringAsync(`${dir}f${i}.png`, png, {
            encoding: FileSystem.EncodingType.Base64,
          });
          onProgress((i + 1) / count);
        }
      } finally {
        scene.dispose();
      }
    } finally {
      await GLView.destroyContextAsync(gl);
    }
    const output = `${FileSystem.cacheDirectory}lens_${Date.now()}.mp4`;
    const uri = await overlayLensVideo(
      videoUri,
      plainPath(dir),
      FPS,
      count,
      width,
      height,
      plainPath(output)
    );
    return { uri, width, height };
  } finally {
    await FileSystem.deleteAsync(dir, { idempotent: true });
  }
}
