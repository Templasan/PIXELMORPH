package expo.modules.pixelmorphvideoexport

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Log
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.effect.BitmapOverlay
import androidx.media3.effect.OverlayEffect
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.Transformer
import expo.modules.kotlin.Promise
import java.io.File

/**
 * The camera's alligator lens on a recorded video: the app draws the head for each moment of the
 * video into `f<i>.png` (frame `i` at `fps`, transparent around the head; a missing file means no
 * head then), and this lays them over the video with a Media3 bitmap overlay. Must be started on a
 * thread with a Looper (Transformer's rule), like the editor's export.
 */
object LensVideo {
  fun start(
    context: android.content.Context,
    input: String,
    framesDir: String,
    fps: Double,
    frameCount: Int,
    width: Int,
    height: Int,
    output: String,
    promise: Promise
  ): Transformer {
    // Frames reach the overlay upright and at the display size (the same Presentation the export uses).
    val fit = Presentation.createForWidthAndHeight(width, height, Presentation.LAYOUT_SCALE_TO_FIT_WITH_CROP)
    val blank = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val overlay = object : BitmapOverlay() {
      private var index = -1
      private var bitmap = blank

      override fun getBitmap(presentationTimeUs: Long): Bitmap {
        val i = (presentationTimeUs * fps / 1_000_000).toInt().coerceIn(0, frameCount - 1)
        if (i != index) {
          index = i
          val file = File(framesDir, "f$i.png")
          val decoded = if (file.exists()) BitmapFactory.decodeFile(file.path) else null
          bitmap = when {
            decoded == null -> blank
            decoded.width == width && decoded.height == height -> decoded
            else -> Bitmap.createScaledBitmap(decoded, width, height, true)
          }
        }
        return bitmap
      }
    }
    val item = EditedMediaItem.Builder(MediaItem.fromUri(Uri.parse(input)))
      .setEffects(Effects(emptyList(), listOf(fit, OverlayEffect(listOf(overlay)))))
      .build()
    val outFile = File(output)
    outFile.parentFile?.mkdirs()
    if (outFile.exists()) outFile.delete()
    val transformer = Transformer.Builder(context)
      .setVideoMimeType(MimeTypes.VIDEO_H264)
      .addListener(object : Transformer.Listener {
        override fun onCompleted(composition: Composition, exportResult: ExportResult) {
          promise.resolve(Uri.fromFile(outFile).toString())
        }

        override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
          Log.e("PixelMorphLens", "lens video failed", exportException)
          val root = generateSequence<Throwable>(exportException) { it.cause }.last()
          promise.reject(
            "ERR_LENS_VIDEO",
            "${exportException.message}: ${root.javaClass.simpleName} ${root.message ?: ""}".trim(),
            exportException
          )
        }
      })
      .build()
    transformer.start(item, output)
    return transformer
  }
}
