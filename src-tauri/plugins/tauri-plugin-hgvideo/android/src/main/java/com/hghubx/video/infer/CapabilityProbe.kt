package com.hghubx.video.infer

import android.content.Context
import android.os.Build
import android.os.Process
import com.hghubx.video.BuildConfig
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer

/** 能力探测（设计 §8.3）。按顺序执行，任一步失败即停并给出原因码。
 *  全部通过才 usable=true；任何路径都不会在没有真实 HTP 推理的情况下返回 ok。 */
object CapabilityProbe {
    class Options(
        val warmup: Int = 3,
        val runs: Int = 30,
        /** 同一模型在 CPU EP 上的对照计时次数；0 表示不跑 */
        val cpuRuns: Int = 0,
        val profilingLevel: String = "off",
        val profilingCsv: File? = null,
        val verboseLog: Boolean = false,
        val perfMode: String = "burst",
        /** 仅供反向测试：把运行库目录指到别处，验证 runtime_libs_missing 路径 */
        val libDirOverride: File? = null,
    )

    class Step(val name: String, val ok: Boolean, val ms: Double, val detail: String)

    class Result(
        var usable: Boolean = false,
        var reason: String = "session_create_failed",
        var detail: String = "",
        var socModel: String = "",
        var modelId: String = "",
        var p50Ms: Double = -1.0, var p95Ms: Double = -1.0, var minMs: Double = -1.0,
        var cpuP50Ms: Double = -1.0, var cpuMeanAbs: Double = -1.0,
        var goldenMeanAbs: Double = -1.0, var goldenMaxAbs: Double = -1.0,
        var sessionCreateMs: Double = -1.0,
        val steps: ArrayList<Step> = ArrayList(),
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            put("usable", usable); put("reason", reason); put("detail", detail)
            put("socModel", socModel); put("modelId", modelId)
            put("qnnVersion", BuildConfig.QNN_RUNTIME_VERSION); put("ortVersion", BuildConfig.ORT_VERSION)
            if (p50Ms >= 0) { put("p50Ms", r(p50Ms)); put("p95Ms", r(p95Ms)); put("minMs", r(minMs)) }
            if (cpuP50Ms >= 0) { put("cpuP50Ms", r(cpuP50Ms)); put("cpuVsGoldenMeanAbs", cpuMeanAbs) }
            if (goldenMeanAbs >= 0) { put("goldenMeanAbs", goldenMeanAbs); put("goldenMaxAbs", goldenMaxAbs) }
            if (sessionCreateMs >= 0) put("sessionCreateMs", r(sessionCreateMs))
            put("steps", JSONArray().also { a -> steps.forEach { s ->
                a.put(JSONObject().put("step", s.name).put("ok", s.ok).put("ms", r(s.ms)).put("detail", s.detail)) } })
        }
        private fun r(v: Double) = Math.round(v * 100.0) / 100.0
    }

    /** 与 tools/wm-models/build_models.py fill_input() 逐位一致的固定输入。 */
    fun fillInput(spec: TensorSpec, buf: FloatBuffer) {
        val c = spec.shape[1]; val h = spec.shape[2]; val w = spec.shape[3]
        buf.clear()
        when (spec.fill) {
            "ramp" -> for (ci in 0 until c) for (y in 0 until h) for (x in 0 until w)
                buf.put(((x + 2 * y + 40 * ci) % 256).toFloat() / 255f)
            "center_box" -> for (ci in 0 until c) for (y in 0 until h) for (x in 0 until w)
                buf.put(if (y >= h * 3 / 8 && y < h * 5 / 8 && x >= w * 3 / 8 && x < w * 5 / 8) 1f else 0f)
            else -> error("unknown fill ${spec.fill}")
        }
        buf.flip()
    }

    fun run(ctx: Context, modelDir: File, o: Options = Options()): Result {
        val res = Result()
        fun step(name: String, failReason: String, block: () -> String): Boolean {
            val t0 = System.nanoTime()
            return try {
                val d = block()
                res.steps += Step(name, true, (System.nanoTime() - t0) / 1e6, d)
                true
            } catch (e: Fail) {
                res.steps += Step(name, false, (System.nanoTime() - t0) / 1e6, e.message ?: "")
                res.reason = e.reason ?: failReason; res.detail = (e.message ?: "").take(300)
                false
            } catch (e: Throwable) {
                val msg = "${e.javaClass.simpleName}: ${e.message}".take(300)
                res.steps += Step(name, false, (System.nanoTime() - t0) / 1e6, msg)
                res.reason = failReason; res.detail = msg
                false
            }
        }

        // 1. ABI
        if (!step("abi", "abi_not_arm64") {
                val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: ""
                if (abi != "arm64-v8a" || !Process.is64Bit()) throw Fail("abi=$abi is64=${Process.is64Bit()}")
                abi
            }) return res

        // 2. SoC（只是提示，后面的步骤才是判据）
        res.socModel = OrtRuntime.socModel()
        var arch = ""
        var manifest: ModelManifest? = null
        if (!step("soc", "soc_unsupported") {
                val mf = OrtRuntime.socManufacturer()
                arch = OrtRuntime.HTP_ARCH[res.socModel] ?: throw Fail("soc=${res.socModel} manufacturer=$mf 不在已验证列表")
                if (!mf.equals("QTI", true) && !mf.contains("Qualcomm", true)) throw Fail("manufacturer=$mf")
                "${res.socModel} htp=$arch"
            }) return res

        // 3. 运行库与 skel 在位
        var skelDir: File? = null
        if (!step("runtime_libs", "runtime_libs_missing") {
                val libs = OrtRuntime.prepareLibs(ctx, arch, o.libDirOverride)
                if (libs.missing.isNotEmpty() || libs.skelDir == null) throw Fail("missing(${libs.how}): ${libs.missing.joinToString(",")}")
                skelDir = libs.skelDir
                "qnn-runtime ${BuildConfig.QNN_RUNTIME_VERSION} / ort ${BuildConfig.ORT_VERSION} / libs=${libs.how}"
            }) return res

        // 4. 模型存在且哈希一致
        if (!step("model", "model_missing") {
                if (!File(modelDir, ModelManifest.FILE).isFile) throw Fail("no manifest in ${modelDir.name}")
                val m = ModelManifest.load(modelDir)
                res.modelId = m.id
                m.verify(modelDir)?.let { (f, why) ->
                    throw Fail("$f $why", if (why == "missing") "model_missing" else "model_hash_mismatch")
                }
                if (m.socs.isNotEmpty() && res.socModel !in m.socs) throw Fail("model socs=${m.socs}", "soc_unsupported")
                manifest = m
                m.id
            }) return res
        val m = manifest!!

        // 5. 严格模式（禁用 CPU 回退）建 HTP 会话
        val backend = OrtBackend(ctx, modelDir, m, ExecDevice.HTP,
            OrtRuntime.Options(perfMode = o.perfMode, profilingLevel = o.profilingLevel, profilingCsv = o.profilingCsv, verboseLog = o.verboseLog), skelDir)
        try {
            if (!step("htp_session_strict", "session_create_failed") {
                    val t0 = System.nanoTime()
                    try { backend.open() } catch (e: Throwable) {
                        val msg = "${e.javaClass.simpleName}: ${e.message}"
                        throw Fail(msg, if (msg.contains("CPU EP", true) || msg.contains("fallback", true)) "cpu_fallback_detected" else "session_create_failed")
                    }
                    res.sessionCreateMs = (System.nanoTime() - t0) / 1e6
                    "disable_cpu_ep_fallback=1 backend=libQnnHtp.so"
                }) return res

            for (spec in m.inputs) fillInput(spec, backend.input(spec.name))
            val out = ByteBuffer.allocateDirect(backend.outputCount * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()

            // 6. 预热
            if (!step("warmup", "warmup_failed") {
                    repeat(o.warmup) { backend.run(out) }
                    "${o.warmup} runs"
                }) return res

            // 7. 与随模型发布的基准输出比对
            if (!step("golden", "golden_mismatch") {
                    val g = m.golden ?: return@step "no golden in manifest (skipped)"
                    val (mean, max) = compareGolden(out, m.outputShape, File(modelDir, g.file), g)
                    res.goldenMeanAbs = mean; res.goldenMaxAbs = max
                    if (mean > g.meanAbsTol || max > g.maxAbsTol) throw Fail("meanAbs=$mean(tol ${g.meanAbsTol}) maxAbs=$max(tol ${g.maxAbsTol})")
                    "meanAbs=%.5f maxAbs=%.5f".format(mean, max)
                }) return res

            // 8. 计时与预算
            if (!step("latency", "too_slow") {
                    val ms = DoubleArray(o.runs) { backend.run(out) / 1e6 }.also { it.sort() }
                    res.p50Ms = pct(ms, 0.50); res.p95Ms = pct(ms, 0.95); res.minMs = ms.first()
                    val b = m.budgetMs
                    if (b != null && res.p95Ms > b) throw Fail("p95=%.2fms > budget %.1fms".format(res.p95Ms, b))
                    "p50=%.2f p95=%.2f n=%d budget=%s".format(res.p50Ms, res.p95Ms, o.runs, b?.toString() ?: "none")
                }) return res
        } finally {
            backend.release()
        }

        // 对照：同一模型在 CPU EP 上的耗时（设计 §10.4 第 3 条）。失败不影响 NPU 结论。
        if (o.cpuRuns > 0) step("cpu_baseline", res.reason) {
            val cpu = OrtBackend(ctx, modelDir, m, ExecDevice.CPU)
            try {
                cpu.open()
                for (spec in m.inputs) fillInput(spec, cpu.input(spec.name))
                val out = ByteBuffer.allocateDirect(cpu.outputCount * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()
                cpu.run(out)
                val ms = DoubleArray(o.cpuRuns) { cpu.run(out) / 1e6 }.also { it.sort() }
                res.cpuP50Ms = pct(ms, 0.50)
                m.golden?.let { g -> res.cpuMeanAbs = compareGolden(out, m.outputShape, File(modelDir, g.file), g).first }
                "cpu p50=%.2f n=%d".format(res.cpuP50Ms, o.cpuRuns)
            } finally { cpu.release() }
        }

        res.usable = true; res.reason = "ok"; res.detail = ""
        return res
    }

    private class Fail(msg: String, val reason: String? = null) : Exception(msg)

    fun pct(sorted: DoubleArray, p: Double): Double =
        if (sorted.isEmpty()) -1.0 else sorted[minOf(sorted.size - 1, Math.ceil(p * sorted.size).toInt() - 1).coerceAtLeast(0)]

    /** 返回 (平均绝对误差, 最大绝对误差)。 */
    fun compareGolden(out: FloatBuffer, outShape: IntArray, goldenFile: File, g: GoldenSpec): Pair<Double, Double> {
        val c = outShape[1]; val h = outShape[2]; val w = outShape[3]
        val gh = g.shape[1]; val gw = g.shape[2]
        val gb = ByteBuffer.wrap(goldenFile.readBytes()).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
        require(gb.remaining() == c * gh * gw) { "golden size ${gb.remaining()} != ${c * gh * gw}" }
        var sum = 0.0; var max = 0.0; var n = 0
        for (ci in 0 until c) for (gy in 0 until gh) for (gx in 0 until gw) {
            val v = out.get(ci * h * w + gy * g.stride * w + gx * g.stride)
            val d = Math.abs((v - gb.get(ci * gh * gw + gy * gw + gx)).toDouble())
            if (d.isNaN()) return Double.MAX_VALUE to Double.MAX_VALUE
            sum += d; if (d > max) max = d; n++
        }
        return sum / n to max
    }
}
