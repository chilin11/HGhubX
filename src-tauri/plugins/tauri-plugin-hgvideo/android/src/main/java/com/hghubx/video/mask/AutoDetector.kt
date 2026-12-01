package com.hghubx.video.mask

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.TensorInfo
import android.content.Context
import com.hghubx.video.frame.Frame
import com.hghubx.video.frame.IntRect
import com.hghubx.video.infer.*
import org.json.JSONObject
import java.io.Closeable
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

/** Optional APK-only detector contract, not a bundled/general detector. See docs/auto-watermark-playback.md.
 * v1: RGB stretch -> [1,64,6] normalized xyxy. v2 personal YOLO11: centered RGB letterbox/114
 * -> [1,5,2100] raw pixel xywh/probability; CPU decoding/NMS is not model inference.
 * No arbitrary URL/path, pickle loading, CPU inference fallback, OCR-as-watermark or synthetic weights. */
class AutoDetector private constructor(private val session: ai.onnxruntime.OrtSession, private val rawYolo: Boolean,
    val confidence: Float) : Closeable {
    val contract = if (rawYolo) "hgvideo-yolo11-raw-v2" else "hgvideo-boxes-v1"
    var lastCandidates = emptyList<IntRect>(); private set
    var maxScore = 0f; private set
    var goldenMeanAbs = 0.0; private set
    var goldenMaxCoordAbs = 0.0; private set
    var goldenAllCoordMaxAbs = 0.0; private set
    var goldenMaxScoreAbs = 0.0; private set
    private val input = ByteBuffer.allocateDirect(3 * SIZE * SIZE * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()
    private val tensor = OnnxTensor.createTensor(OrtRuntime.env, input, longArrayOf(1, 3, SIZE.toLong(), SIZE.toLong()))
    private var previous = emptyList<IntRect>()
    private var previousTime = -1.0
    var inferMs = 0.0; private set

    private fun run(): FloatArray {
        val start = System.nanoTime()
        session.run(mapOf((if (rawYolo) "images" else "image") to tensor)).use { result ->
            inferMs = (System.nanoTime() - start) / 1e6
            val out = result.get(if (rawYolo) "output0" else "detections").orElseThrow { IllegalStateException("detector_incompatible") } as OnnxTensor
            val fb = out.floatBuffer
            check(fb.remaining() == if (rawYolo) 5*2100 else 64*6) { "detector_incompatible" }
            return FloatArray(fb.remaining()).also { fb.get(it); check(it.all { v -> v.isFinite() }) { "detector_invalid_output" } }
        }
    }

    /** Current-frame detections only. Two consecutive spatial confirmations; a miss immediately clears masks.
     * Movement follows re-detection, never stale velocity extrapolation. Fast/uncertain movers remain original. */
    fun detect(frame: Frame, time: Double): List<IntRect> {
        if (rawYolo) Yolo11Boxes.input(frame,input) else frame.readWindow(IntRect(0, 0, frame.width, frame.height), SIZE, input)
        val values = run()
        maxScore=if (rawYolo) values.sliceArray(4*2100 until 5*2100).maxOrNull() ?: 0f
            else (0 until 64).maxOf { values[it*6+4] }
        val candidates = ArrayList<Pair<Float, IntRect>>()
        if (rawYolo) candidates.addAll(Yolo11Boxes.candidates(values,frame.width,frame.height,confidence))
        else for (i in 0 until 64) {
            val k = i * 6; val score = values[k + 4]
            if (score < confidence || score > 1f || values[k + 5] != 0f) continue
            val x0 = values[k]; val y0 = values[k + 1]; val x1 = values[k + 2]; val y1 = values[k + 3]
            if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1 || x1 <= x0 || y1 <= y0 || (x1-x0)*(y1-y0) > .12f) continue
            val r = IntRect((x0 * frame.width).toInt(), (y0 * frame.height).toInt(),
                kotlin.math.ceil((x1-x0) * frame.width).toInt(), kotlin.math.ceil((y1-y0) * frame.height).toInt())
            if (r.w >= 3 && r.h >= 3 && r.right <= frame.width && r.bottom <= frame.height) candidates += score to r
        }
        val safe = Yolo11Boxes.select(candidates,frame.width,frame.height)
        lastCandidates=safe
        val confirmed = if (time > previousTime && time - previousTime <= .25)
            safe.filter { r -> previous.any { it.iou(r) >= .15 } } else emptyList()
        previous = safe.toList(); previousTime = time
        return confirmed
    }

    override fun close() { try { tensor.close() } finally { session.close() } }

    companion object {
        const val SIZE = 320
        private const val PREFIX = "wm-models/auto-detector-v1"
        fun present(ctx: Context) = ctx.assets.list(PREFIX)?.contains("manifest.json") == true
        fun open(ctx: Context, diagnostics: Boolean = false): AutoDetector {
            check(present(ctx)) { "detector_model_missing" }
            val manifest = JSONObject(ctx.assets.open("$PREFIX/manifest.json").bufferedReader().use { it.readText() })
            val rawYolo=manifest.getInt("version")==2 && manifest.getString("contract")=="hgvideo-yolo11-raw-v2"
            check(rawYolo || (manifest.getInt("version")==1 && manifest.getString("contract")=="hgvideo-boxes-v1")) { "detector_incompatible" }
            val confidence=if (rawYolo) manifest.getDouble("confidence").toFloat() else .9f
            check(confidence.isFinite() && confidence in .25f.. .9f) { "detector_incompatible" }
            if (rawYolo) check(manifest.getString("preprocess")=="rgb-letterbox-center-114-320") { "detector_incompatible" }
            check(manifest.getString("license").isNotBlank() && manifest.getString("source").startsWith("https://")) { "detector_provenance_missing" }
            val dir = File(ctx.noBackupFilesDir, "auto-detector-v1").apply { mkdirs() }
            for (name in listOf("detector.onnx", "golden.bin", "LICENSE.txt")) {
                val bytes = ctx.assets.open("$PREFIX/$name").use { it.readBytes() }
                check(bytes.isNotEmpty() && bytes.size <= 64 * 1024 * 1024) { "detector_incompatible" }
                val hash = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
                check(hash == manifest.getJSONObject("files").getString(name)) { "detector_hash_mismatch" }
                File(dir, name).writeBytes(bytes)
            }
            val arch = OrtRuntime.HTP_ARCH[OrtRuntime.socModel()] ?: error("soc_unsupported")
            val libs = OrtRuntime.prepareLibs(ctx, arch)
            check(libs.missing.isEmpty() && libs.skelDir != null) { "runtime_libs_missing" }
            val profile=if (diagnostics) File(ctx.filesDir,"selftest/auto-detector-profile.csv").also { it.parentFile?.mkdirs() } else null
            val session = OrtRuntime.open(ctx, File(dir, "detector.onnx"), ExecDevice.HTP,
                OrtRuntime.Options(perfMode = if (rawYolo) "balanced" else "power_saver", verboseLog=diagnostics,
                    profilingLevel=if (diagnostics) "basic" else "off", profilingCsv=profile), libs.skelDir)
            var detector: AutoDetector? = null
            try {
                check((session.inputInfo[if (rawYolo) "images" else "image"]?.info as? TensorInfo)?.shape?.contentEquals(longArrayOf(1,3,320,320)) == true &&
                    (session.outputInfo[if (rawYolo) "output0" else "detections"]?.info as? TensorInfo)?.shape?.contentEquals(if (rawYolo) longArrayOf(1,5,2100) else longArrayOf(1,64,6)) == true) { "detector_incompatible" }
                detector = AutoDetector(session,rawYolo,confidence)
                val f = FloatArray(3*SIZE*SIZE) { k -> val c=k/(SIZE*SIZE); val p=k%(SIZE*SIZE); ((p%SIZE+2*(p/SIZE)+40*c)%256)/255f }
                detector.input.clear(); detector.input.put(f); detector.input.flip()
                val actual = detector.run()
                val bytes = File(dir, "golden.bin").readBytes()
                check(bytes.size == actual.size*4) { "detector_incompatible" }
                val expectedBuffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
                val expected=FloatArray(actual.size).also { expectedBuffer.get(it) }
                check(expected.all { it.isFinite() }) { "detector_golden_mismatch" }
                // Raw YOLO includes 2100 background regressions even when their probability is near zero.
                // Keep global mean + every probability check; compare coordinates on the union of the
                // 64 highest-probability anchors from BOTH outputs. Preserve all-coordinate max as evidence.
                val relevant=if (rawYolo) ((0 until 2100).sortedByDescending { expected[4*2100+it] }.take(64)+
                    (0 until 2100).sortedByDescending { actual[4*2100+it] }.take(64)).toSet() else emptySet()
                if (diagnostics) {
                    val buffer=ByteBuffer.allocate(actual.size*4).order(ByteOrder.LITTLE_ENDIAN)
                    buffer.asFloatBuffer().put(actual)
                    File(ctx.filesDir,"selftest/auto-detector-golden-htp.bin").writeBytes(buffer.array())
                }
                var sum = 0.0; var max = 0.0; var coordMax=0.0; var allCoordMax=0.0; var scoreMax=0.0
                for ((i,a) in actual.withIndex()) {
                    val coordinate=rawYolo && i<4*2100
                    val d=kotlin.math.abs(a-expected[i]).toDouble()/(if (coordinate) 320 else 1)
                    sum+=d; max=maxOf(max,d)
                    if (coordinate) {
                        allCoordMax=maxOf(allCoordMax,d)
                        if (i%2100 in relevant) coordMax=maxOf(coordMax,d)
                    } else scoreMax=maxOf(scoreMax,d)
                }
                detector.goldenMeanAbs=sum/actual.size; detector.goldenMaxCoordAbs=coordMax
                detector.goldenAllCoordMaxAbs=allCoordMax; detector.goldenMaxScoreAbs=scoreMax
                check(if (rawYolo) sum/actual.size<=.003 && coordMax<=.02 && scoreMax<=.05 else sum/actual.size<=.02 && max<=.1) {
                    "detector_golden_mismatch mean=${sum/actual.size} coord=$coordMax score=$scoreMax"
                }
                return detector
            } catch (e: Throwable) { if (detector != null) detector.close() else session.close(); throw e }
        }
    }
}
