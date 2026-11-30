package expo.modules.pixelmorphvideoexport

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.media.MediaCodecList
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.os.Build
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.heifwriter.HeifWriter
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.SonicAudioProcessor
import androidx.media3.common.util.Clock
import androidx.media3.common.OverlaySettings
import androidx.media3.effect.BitmapOverlay
import androidx.media3.effect.MatrixTransformation
import androidx.media3.effect.OverlayEffect
import androidx.media3.effect.Presentation
import androidx.media3.effect.StaticOverlaySettings
import androidx.media3.effect.ScaleAndRotateTransformation
import androidx.media3.effect.SpeedChangeEffect
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultAssetLoaderFactory
import androidx.media3.transformer.DefaultDecoderFactory
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.InAppFragmentedMp4Muxer
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

/**
 * Joins, trims, speeds up/slows down, rotates and cross-blends clips with transitions to the editor
 * clips, into one H.264/AAC mp4 with Google Media3 Transformer (hardware encoder, no FFmpeg).
 * Transformer has to be driven from a thread with a Looper, so everything is started on the
 * main looper; the encoding itself runs on Media3 own threads.
 */
class PixelMorphVideoExportModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val main = Handler(Looper.getMainLooper())
  private var current: Transformer? = null
  /** The promise of the running export; settled by its listener, or by cancel. */
  private var pending: Promise? = null

  override fun definition() = ModuleDefinition {
    Name("PixelMorphVideoExport")

    Events("onProgress", "onSpeechProgress")

    AsyncFunction("exportVideo") { options: ExportOptions, promise: Promise ->
      main.post {
        try {
          start(options, promise)
        } catch (error: Throwable) {
          Log.e("PixelMorphExport", "export could not start", error)
          promise.reject("ERR_VIDEO_EXPORT", error.message ?: "Video export failed", error)
        }
      }
    }

    // Exact frame at `timeMs` as a JPEG in the cache dir. expo-video-thumbnails seeks with
    // OPTION_CLOSEST_SYNC (keyframes only), so frames of a clip with sparse keyframes all came
    // out identical; OPTION_CLOSEST decodes up to the requested instant.
    AsyncFunction("extractFrame") { uri: String, timeMs: Long, maxWidth: Int, promise: Promise ->
      Thread {
        val retriever = MediaMetadataRetriever()
        try {
          retriever.setDataSource(context, Uri.parse(uri))
          val timeUs = timeMs * 1000
          val raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST)
            ?: throw IllegalStateException("No frame at $timeMs ms")
          val frame = if (maxWidth > 0 && raw.width > maxWidth) {
            val height = (raw.height.toLong() * maxWidth / raw.width).toInt().coerceAtLeast(1)
            Bitmap.createScaledBitmap(raw, maxWidth, height, true).also { raw.recycle() }
          } else {
            raw
          }
          val file = File.createTempFile("pm_frame_", ".jpg", context.cacheDir)
          file.outputStream().use { frame.compress(Bitmap.CompressFormat.JPEG, 85, it) }
          promise.resolve(
            mapOf("uri" to Uri.fromFile(file).toString(), "width" to frame.width, "height" to frame.height)
          )
        } catch (error: Throwable) {
          promise.reject("ERR_EXTRACT_FRAME", error.message ?: "Could not extract frame", error)
        } finally {
          retriever.release()
        }
      }.start()
    }

    // Rotation tag of a video file (0, 90, 180 or 270): how it was recorded, which the player and
    // the exporter already apply. Null when the file cannot be read.
    AsyncFunction("probeRotation") { uri: String, promise: Promise ->
      Thread {
        val retriever = MediaMetadataRetriever()
        try {
          retriever.setDataSource(context, Uri.parse(uri))
          val rotation = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)
          promise.resolve(rotation?.toIntOrNull())
        } catch (error: Throwable) {
          promise.resolve(null)
        } finally {
          retriever.release()
        }
      }.start()
    }

    // Stored size, rotation tag and duration from the container metadata (no frame decode).
    // Null when the file cannot be read or has no video track.
    AsyncFunction("probeVideo") { uri: String, promise: Promise ->
      Thread {
        val retriever = MediaMetadataRetriever()
        try {
          retriever.setDataSource(context, Uri.parse(uri))
          fun key(k: Int) = retriever.extractMetadata(k)?.toIntOrNull()
          val width = key(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)
          val height = key(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
          val durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
          if (width == null || height == null || durationMs == null) {
            promise.resolve(null)
          } else {
            promise.resolve(
              mapOf(
                "width" to width,
                "height" to height,
                "rotation" to (key(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION) ?: 0),
                "durationMs" to durationMs
              )
            )
          }
        } catch (error: Throwable) {
          promise.resolve(null)
        } finally {
          retriever.release()
        }
      }.start()
    }

    // RF-037: the codec of each track (MIME as the platform names it, e.g. video/avc), in order.
    AsyncFunction("probeCodecs") { uri: String, promise: Promise ->
      Thread {
        val extractor = MediaExtractor()
        try {
          extractor.setDataSource(context, Uri.parse(uri), null)
          val mimes = (0 until extractor.trackCount).mapNotNull {
            extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)
          }
          promise.resolve(mimes)
        } catch (error: Throwable) {
          promise.resolve(emptyList<String>())
        } finally {
          extractor.release()
        }
      }.start()
    }

    // RF-057: Android 9+ with a HEIC or HEVC encoder (HeifWriter uses either).
    Function("heicSupported") {
      heicSupported()
    }

    // Encodes the image file at `inputPath` (PNG/JPEG, plain path) into a HEIC at `outputPath`.
    AsyncFunction("encodeHeic") { inputPath: String, outputPath: String, quality: Int, promise: Promise ->
      if (!heicSupported()) {
        promise.reject("ERR_HEIC", "HEIC_UNSUPPORTED", null)
        return@AsyncFunction
      }
      Thread {
        var bitmap: Bitmap? = null
        try {
          bitmap = BitmapFactory.decodeFile(inputPath)
            ?: throw IllegalArgumentException("cannot decode $inputPath")
          File(outputPath).delete()
          writeHeic(bitmap, outputPath, quality.coerceIn(1, 100))
          promise.resolve(mapOf("sizeBytes" to File(outputPath).length()))
        } catch (error: Throwable) {
          Log.e("PixelMorphExport", "encodeHeic failed", error)
          File(outputPath).delete()
          promise.reject("ERR_HEIC", error.message ?: "HEIC encode failed", error)
        } finally {
          bitmap?.recycle()
        }
      }.start()
    }

    AsyncFunction("segmentSubject") { inputUri: String, outputPath: String, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject("NO_CONTEXT", "The app is not ready.", null)
        return@AsyncFunction
      }
      SubjectCutout.run(context, inputUri, outputPath, promise)
    }

    Function("speechModelReady") {
      appContext.reactContext?.let { SpeechCaptions.modelReady(it) } ?: false
    }

    AsyncFunction("transcribeSpeech") { uri: String, inMs: Double, outMs: Double, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject("NO_CONTEXT", "NO_CONTEXT", null)
        return@AsyncFunction
      }
      SpeechCaptions.run(context, uri, inMs.toLong(), outMs.toLong(), { stage, percent ->
        sendEvent("onSpeechProgress", mapOf("stage" to stage, "percent" to percent))
      }, promise)
    }

    Function("cancelSpeech") {
      SpeechCaptions.cancel()
    }

    AsyncFunction("labelImage") { uri: String, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) promise.reject("NO_CONTEXT", "The app is not ready.", null)
      else SceneAndFaces.labels(context, uri, promise)
    }

    AsyncFunction("detectFaces") { uri: String, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) promise.reject("NO_CONTEXT", "The app is not ready.", null)
      else SceneAndFaces.faces(context, uri, promise)
    }

    // The camera's alligator lens over a recorded video (frames drawn by the app; see LensVideo).
    AsyncFunction("overlayLensVideo") { input: String, framesDir: String, fps: Double, frameCount: Int,
      width: Int, height: Int, output: String, promise: Promise ->
      main.post {
        try {
          LensVideo.start(context, input, framesDir, fps, frameCount, width, height, output, promise)
        } catch (error: Throwable) {
          Log.e("PixelMorphLens", "lens video could not start", error)
          promise.reject("ERR_LENS_VIDEO", error.message ?: "Lens video failed", error)
        }
      }
    }

    AsyncFunction("detectLiveFace") { luma: String, width: Int, height: Int, rotation: Int, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) promise.reject("NO_CONTEXT", "The app is not ready.", null)
      else LiveFace.detect(context, luma, width, height, rotation, promise)
    }

    Function("cancel") {
      main.post {
        current?.cancel()
        current = null
        // Media3's cancel() calls no listener: settle the promise here or JS waits forever.
        pending?.reject("ERR_VIDEO_EXPORT", "CANCELLED", null)
        pending = null
      }
    }
  }

  private fun start(options: ExportOptions, promise: Promise) {
    if (options.clips.isEmpty()) {
      promise.reject("ERR_VIDEO_EXPORT", "Nothing to export", null)
      return
    }

    val fit = Presentation.createForWidthAndHeight(
      options.width,
      options.height,
      Presentation.LAYOUT_SCALE_TO_FIT_WITH_CROP
    )
    val items = options.clips.map { buildItem(it, fit, options.width, options.height) }
    // Clips may or may not carry audio (a screen recording has none, a camera clip does);
    // forcing the track makes the silent ones export as silence instead of failing.
    val sequence = EditedMediaItemSequence.Builder(*items.toTypedArray())
      .experimentalSetForceAudioTrack(true)
      .build()
    val sequences = mutableListOf(sequence)
    if (options.audio.isNotEmpty()) {
      val audioBuilder = EditedMediaItemSequence.Builder().setIsLooping(false)
      var cursorMs = 0L
      for (a in options.audio) {
        if (a.startMs > cursorMs) audioBuilder.addGap((a.startMs - cursorMs) * 1000)
        audioBuilder.addItem(buildAudioItem(a))
        cursorMs = a.startMs + (a.outMs - a.inMs)
      }
      sequences.add(audioBuilder.build())
    }
    val composition = Composition.Builder(sequences).build()

    val encoderFactory = DefaultEncoderFactory.Builder(context)
      .apply {
        if (options.bitrate > 0 || options.keyFrameIntervalSeconds > 0) {
          val settings = VideoEncoderSettings.Builder()
          if (options.bitrate > 0) settings.setBitrate(options.bitrate)
          if (options.keyFrameIntervalSeconds > 0) {
            settings.setiFrameIntervalSeconds(options.keyFrameIntervalSeconds.toFloat())
          }
          setRequestedVideoEncoderSettings(settings.build())
        }
      }
      .build()

    val outputFile = File(options.outputPath)
    outputFile.parentFile?.mkdirs()
    if (outputFile.exists()) outputFile.delete()

    // A file above the hardware decoder's limit (4K on a Samsung A11) failed at once without this.
    val decoderFactory = DefaultDecoderFactory.Builder(context).setEnableDecoderFallback(true).build()

    var finished = false
    val transformer = Transformer.Builder(context)
      .setAssetLoaderFactory(DefaultAssetLoaderFactory(context, decoderFactory, Clock.DEFAULT, null))
      .apply { if (options.fragmented) setMuxerFactory(InAppFragmentedMp4Muxer.Factory()) }
      .setVideoMimeType(MimeTypes.VIDEO_H264)
      .setAudioMimeType(MimeTypes.AUDIO_AAC)
      .setEncoderFactory(encoderFactory)
      .addListener(object : Transformer.Listener {
        override fun onCompleted(composition: Composition, exportResult: ExportResult) {
          finished = true
          current = null
          pending = null
          promise.resolve(
            ExportResultRecord(
              uri = Uri.fromFile(outputFile).toString(),
              sizeBytes = outputFile.length(),
              durationMs = exportResult.approximateDurationMs
            )
          )
        }

        override fun onError(
          composition: Composition,
          exportResult: ExportResult,
          exportException: ExportException
        ) {
          finished = true
          current = null
          pending = null
          Log.e("PixelMorphExport", "export failed", exportException)
          // The top-level message ("Video frame processing error") hides the real reason.
          val root = generateSequence<Throwable>(exportException) { it.cause }.last()
          promise.reject(
            "ERR_VIDEO_EXPORT",
            "${exportException.message}: ${root.javaClass.simpleName} ${root.message ?: ""}".trim(),
            exportException
          )
        }
      })
      .build()

    current = transformer
    pending = promise
    transformer.start(composition, options.outputPath)

    val holder = ProgressHolder()
    val poll = object : Runnable {
      override fun run() {
        // A cancelled export never reaches the listener, so also stop once it is no longer current.
        if (finished || current !== transformer) return
        if (transformer.getProgress(holder) != Transformer.PROGRESS_STATE_NOT_STARTED) {
          sendEvent("onProgress", mapOf("progress" to holder.progress))
        }
        main.postDelayed(this, 250)
      }
    }
    main.postDelayed(poll, 250)
  }

  /**
   * A transition is the last frame of the clip that leaves, laid over the first moments of the
   * clip that arrives (a Media3 bitmap overlay on the incoming clip). The incoming clip plays
   * underneath from its first frame while the old frame, frozen, fades out (fade), leaves to the
   * left (slide), leaves to the right (wipe) or grows to 130% while fading (zoom). The video is
   * not lengthened: the transition plays over the start of the incoming clip.
   * Frame times passed to the overlay are on the whole timeline, so each clip subtracts its start.
   */
  private fun transitionEffects(clip: ExportClip, width: Int, height: Int): List<Effect> {
    val inUs = clip.transitionInMs * 1000
    if (clip.transitionIn.isEmpty() || inUs <= 0 || clip.transitionFrameUri.isEmpty()) {
      return emptyList()
    }
    val frame = outgoingFrame(clip, width, height) ?: return emptyList()
    val startUs = clip.startMs * 1000
    val type = clip.transitionIn

    val overlay = object : BitmapOverlay() {
      override fun getBitmap(presentationTimeUs: Long): Bitmap = frame

      override fun getOverlaySettings(presentationTimeUs: Long): OverlaySettings {
        val p = ((presentationTimeUs - startUs).toFloat() / inUs).coerceIn(0f, 1f)
        val builder = StaticOverlaySettings.Builder()
        when (type) {
          // The old frame is pushed out to the left (slide) or the right (wipe). Anchors only
          // accept -1..1, so the frame's trailing edge travels across the whole output instead.
          "slide" -> builder.setOverlayFrameAnchor(1f, 0f).setBackgroundFrameAnchor(1f - 2f * p, 0f)
          "wipe" -> builder.setOverlayFrameAnchor(-1f, 0f).setBackgroundFrameAnchor(2f * p - 1f, 0f)
          "zoom" -> builder.setAlphaScale(1f - p).setScale(1f + 0.3f * p, 1f + 0.3f * p)
          else -> builder.setAlphaScale(1f - p)
        }
        return builder.build()
      }
    }
    val overlayEffect = OverlayEffect(listOf(overlay))
    // "Entrada" (slide/wipe): the incoming clip travels with the old frame, side by side. The
    // outgoing overlay above already leaves to the left (slide) / right (wipe); the clip itself
    // starts one full width on the opposite side (NDC spans 2) and slides to 0 over the window.
    // It comes before the overlay, so only the clip moves, not the old frame.
    if (clip.transitionMode == "in" && (type == "slide" || type == "wipe")) {
      val fromX = if (type == "slide") 2f else -2f
      val moveIn = MatrixTransformation { presentationTimeUs ->
        val p = ((presentationTimeUs - startUs).toFloat() / inUs).coerceIn(0f, 1f)
        Matrix().apply { postTranslate(fromX * (1f - p), 0f) }
      }
      return listOf(moveIn, overlayEffect)
    }
    return listOf(overlayEffect)
  }

  /** The leaving clip's frame, turned by its editor rotation and cropped to the output size. */
  private fun outgoingFrame(clip: ExportClip, width: Int, height: Int): Bitmap? {
    val path = Uri.parse(clip.transitionFrameUri).path ?: return null
    // The frame can be a full-size photo (time-lapse): decode it no larger than ~2x the output.
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, bounds)
    var sample = 1
    while (bounds.outWidth / (sample * 2) >= width * 2 && bounds.outHeight / (sample * 2) >= height * 2) {
      sample *= 2
    }
    val raw = BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample })
      ?: return null
    val turned = if (clip.transitionFrameRotation != 0) {
      Bitmap.createBitmap(
        raw, 0, 0, raw.width, raw.height,
        Matrix().apply { postRotate(clip.transitionFrameRotation.toFloat()) }, true
      )
    } else {
      raw
    }
    val out = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val scale = maxOf(width.toFloat() / turned.width, height.toFloat() / turned.height)
    val dx = (width - turned.width * scale) / 2f
    val dy = (height - turned.height * scale) / 2f
    Canvas(out).drawBitmap(
      turned,
      Matrix().apply { postScale(scale, scale); postTranslate(dx, dy) },
      Paint(Paint.FILTER_BITMAP_FLAG)
    )
    return out
  }

  /** An audio-only item: trimmed, with the clip's volume and fades applied by [GainAudioProcessor]. */
  private fun buildAudioItem(a: ExportAudioClip): EditedMediaItem {
    val mediaItem = MediaItem.Builder()
      .setUri(Uri.parse(a.uri))
      .setClippingConfiguration(
        MediaItem.ClippingConfiguration.Builder()
          .setStartPositionMs(a.inMs)
          .setEndPositionMs(a.outMs)
          .build()
      )
      .build()
    val gain = GainAudioProcessor(a.volume.toFloat(), a.fadeInMs, a.fadeOutMs, a.outMs - a.inMs)
    return EditedMediaItem.Builder(mediaItem)
      .setRemoveVideo(true)
      .setEffects(Effects(listOf<AudioProcessor>(gain), emptyList()))
      .build()
  }

  private fun buildItem(
    clip: ExportClip,
    fit: Presentation? = null,
    width: Int = 0,
    height: Int = 0
  ): EditedMediaItem {
    val isImage = clip.kind == "image"
    val mediaItem = MediaItem.Builder()
      .setUri(Uri.parse(clip.uri))
      .apply {
        if (isImage) {
          setImageDurationMs(clip.holdMs)
        } else {
          setClippingConfiguration(
            MediaItem.ClippingConfiguration.Builder()
              .setStartPositionMs(clip.inMs)
              .setEndPositionMs(clip.outMs)
              .build()
          )
        }
      }
      .build()

    val videoEffects = mutableListOf<Effect>()
    val audioProcessors = mutableListOf<AudioProcessor>()

    if (clip.rotation != 0) {
      // Media3 rotates counter-clockwise; the editor rotation is clockwise.
      videoEffects.add(
        ScaleAndRotateTransformation.Builder().setRotationDegrees(-clip.rotation.toFloat()).build()
      )
    }
    if (!isImage && clip.speed != 1.0) {
      videoEffects.add(SpeedChangeEffect(clip.speed.toFloat()))
      audioProcessors.add(SonicAudioProcessor().apply { setSpeed(clip.speed.toFloat()) })
    }
    if (!isImage && clip.volume != 1.0) {
      audioProcessors.add(GainAudioProcessor(clip.volume.toFloat(), 0, 0, clip.outMs - clip.inMs))
    }
    // Fit to the output size first, so the slide/zoom moves the frame the viewer sees.
    if (fit != null) videoEffects.add(fit)
    if (fit != null) videoEffects.addAll(transitionEffects(clip, width, height))

    return EditedMediaItem.Builder(mediaItem)
      .setEffects(Effects(audioProcessors, videoEffects))
      .apply { if (isImage) setFrameRate(30) }
      .build()
  }

  private fun heicSupported(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return false
    return MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.any { info ->
      info.isEncoder && info.supportedTypes.any {
        it.equals(MediaFormat.MIMETYPE_IMAGE_ANDROID_HEIC, true) ||
          it.equals(MediaFormat.MIMETYPE_VIDEO_HEVC, true)
      }
    }
  }

  @androidx.annotation.RequiresApi(Build.VERSION_CODES.P)
  private fun writeHeic(bitmap: Bitmap, outputPath: String, quality: Int) {
    val writer = HeifWriter.Builder(outputPath, bitmap.width, bitmap.height, HeifWriter.INPUT_MODE_BITMAP)
      .setQuality(quality)
      .setMaxImages(1)
      .build()
    try {
      writer.start()
      writer.addBitmap(bitmap)
      // 0 = wait until the file is complete.
      writer.stop(0)
    } finally {
      writer.close()
    }
  }
}
