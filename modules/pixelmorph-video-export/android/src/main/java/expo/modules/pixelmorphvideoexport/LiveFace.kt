package expo.modules.pixelmorphvideoexport

import android.content.Context
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.Face
import com.google.mlkit.vision.face.FaceContour
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetector
import com.google.mlkit.vision.face.FaceDetectorOptions
import expo.modules.kotlin.Promise

/**
 * Camera lens: finds the main face in one small grey camera frame. The detector is kept between
 * calls (creating one per frame would be far too slow); FAST mode, one face; contours for the lips (landmarks followed an open mouth badly).
 */
object LiveFace {
  private const val MIN_FACE_SIZE = 0.1f

  private var detector: FaceDetector? = null
  @Volatile private var ready = false

  private fun client(): FaceDetector = detector ?: FaceDetection.getClient(
    FaceDetectorOptions.Builder()
      .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_FAST)
      .setContourMode(FaceDetectorOptions.CONTOUR_MODE_ALL)
      .setClassificationMode(FaceDetectorOptions.CLASSIFICATION_MODE_ALL)
      .setMinFaceSize(MIN_FACE_SIZE)
      .build()
  ).also { detector = it }

  fun detect(context: Context, luma: String, width: Int, height: Int, rotation: Int, promise: Promise) {
    if (!MlKitModels.hasPlayServices(context)) {
      promise.reject("NO_PLAY_SERVICES", "Google Play services is not available.", null)
      return
    }
    val size = width * height
    if (width <= 0 || height <= 0 || luma.length < size) {
      promise.reject("BAD_FRAME", "The frame is smaller than its size says.", null)
      return
    }
    // ML Kit reads NV21: the grey plane, then flat chroma (128) so the picture stays grey.
    val nv21 = ByteArray(size + size / 2)
    // One grey byte per char (0..255): Latin-1 turns the string back into the bytes.
    System.arraycopy(luma.toByteArray(Charsets.ISO_8859_1), 0, nv21, 0, size)
    java.util.Arrays.fill(nv21, size, nv21.size, 128.toByte())
    val upright = rotation == 90 || rotation == 270
    val uw = (if (upright) height else width).toFloat()
    val uh = (if (upright) width else height).toFloat()
    val d = client()
    val run = {
      try {
        d.process(InputImage.fromByteArray(nv21, width, height, rotation, InputImage.IMAGE_FORMAT_NV21))
          .addOnSuccessListener { faces -> promise.resolve(faces.firstOrNull()?.let { reading(it, uw, uh) }) }
          .addOnFailureListener { promise.reject("FACE_FAILED", it.message ?: "FACE_FAILED", it) }
      } catch (e: Exception) {
        promise.reject("FACE_FAILED", e.message ?: "FACE_FAILED", e)
      }
    }
    if (ready) run()
    else MlKitModels.whenReady(context, d, { ready = true; run() }, {
      promise.reject("MODEL_DOWNLOAD_FAILED", it?.message ?: "MODEL_DOWNLOAD_FAILED", it)
    })
  }

  private fun reading(f: Face, uw: Float, uh: Float): Map<String, Double> {
    val box = f.boundingBox
    val eyes = listOfNotNull(f.leftEyeOpenProbability, f.rightEyeOpenProbability)
    // Mouth opening: the gap between the inner edges of the lips.
    val upper = f.getContour(FaceContour.UPPER_LIP_BOTTOM)?.points
    val lower = f.getContour(FaceContour.LOWER_LIP_TOP)?.points
    val gap = if (upper.isNullOrEmpty() || lower.isNullOrEmpty()) -1.0
    else maxOf(0.0, (lower.map { it.y }.average() - upper.map { it.y }.average()) / box.height())
    // The eyes (centre and corner-to-corner width), where the lens shows the user's own eyes.
    val spots = listOf(FaceContour.LEFT_EYE, FaceContour.RIGHT_EYE).map { type ->
      val pts = f.getContour(type)?.points
      if (pts.isNullOrEmpty()) null
      else Triple(pts.map { it.x }.average(), pts.map { it.y }.average(), (pts.maxOf { it.x } - pts.minOf { it.x }).toDouble())
    }
    val a = spots[0]
    val b = spots[1]
    return mapOf(
      "cx" to (box.exactCenterX() / uw).toDouble(),
      "cy" to (box.exactCenterY() / uh).toDouble(),
      "w" to (box.width() / uw).toDouble(),
      "h" to (box.height() / uh).toDouble(),
      "yaw" to f.headEulerAngleY.toDouble(),
      "pitch" to f.headEulerAngleX.toDouble(),
      "roll" to f.headEulerAngleZ.toDouble(),
      "eyeOpen" to (if (eyes.isEmpty()) -1.0 else eyes.average()),
      "mouth" to gap,
      "eyeAx" to (a?.let { it.first / uw } ?: -1.0),
      "eyeAy" to (a?.let { it.second / uh } ?: -1.0),
      "eyeBx" to (b?.let { it.first / uw } ?: -1.0),
      "eyeBy" to (b?.let { it.second / uh } ?: -1.0),
      "eyeW" to (if (a == null || b == null) -1.0 else (a.third + b.third) / 2 / uw)
    )
  }
}
