package com.hghubx.video.infer

import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtLoggingLevel
import ai.onnxruntime.OrtSession
import android.content.Context
import android.os.Build
import android.system.Os
import java.io.File

/** 推理执行设备。CPU 只用于探测时的对照计时，永远不作为“NPU 后端”上报。 */
enum class ExecDevice { HTP, CPU }

/** ONNX Runtime + QNN Execution Provider 的会话创建（设计 §8.1）。
 *  HTP 会话一律带 session.disable_cpu_ep_fallback=1：任何算子落不到 QNN 就创建失败，
 *  所以“会话创建成功”本身就是“整图在 QNN 上”的可证伪检查，而不是需要相信的日志。 */
object OrtRuntime {
    /** 已在真机验证过的 SoC → HTP 架构代号。不在表里的一律 soc_unsupported，不做推断。 */
    val HTP_ARCH: Map<String, String> = mapOf("SM8750" to "V79")

    val env: OrtEnvironment by lazy { OrtEnvironment.getEnvironment() }

    fun socModel(): String = if (Build.VERSION.SDK_INT >= 31) Build.SOC_MODEL else ""
    fun socManufacturer(): String = if (Build.VERSION.SDK_INT >= 31) Build.SOC_MANUFACTURER else ""

    fun nativeLibDir(ctx: Context): File = File(ctx.applicationInfo.nativeLibraryDir)

    fun requiredLibs(arch: String): List<String> = listOf(
        "libonnxruntime.so", "libonnxruntime4j_jni.so",
        "libQnnHtp.so", "libQnnSystem.so", "libQnnHtpPrepare.so",
        "libQnnHtp${arch}Stub.so", "libQnnHtp${arch}Skel.so",
    )

    /** 运行库定位结果。skelDir 是 DSP 侧能读到 skel 的目录（磁盘上的真实文件）。 */
    class Libs(val missing: List<String>, val skelDir: File?, val how: String)

    /** 核对运行库并保证 skel 在磁盘上。
     *  其余库可以直接从 APK 内（未压缩、页对齐）被 dlopen；但 skel 是 DSP 侧经 fastrpc 按路径读的，
     *  必须是真实文件：已解压安装（旧式打包）时直接用 nativeLibraryDir，否则从 APK 解到应用私有目录。 */
    fun prepareLibs(ctx: Context, arch: String, dirOverride: File? = null): Libs {
        val names = requiredLibs(arch)
        val skel = "libQnnHtp${arch}Skel.so"
        if (dirOverride != null) {
            val miss = names.filter { !File(dirOverride, it).isFile }
            return Libs(miss, if (skel in miss) null else dirOverride, "override")
        }
        val dir = nativeLibDir(ctx)
        if (names.all { File(dir, it).isFile }) return Libs(emptyList(), dir, "extracted")
        val apks = listOf(ctx.applicationInfo.sourceDir) + (ctx.applicationInfo.splitSourceDirs?.toList() ?: emptyList())
        val found = HashMap<String, Pair<String, Long>>()
        for (apk in apks) java.util.zip.ZipFile(apk).use { z ->
            for (n in names) z.getEntry("lib/arm64-v8a/$n")?.let { found[n] = apk to it.size }
        }
        val miss = names.filter { it !in found && !File(dir, it).isFile }
        if (miss.isNotEmpty()) return Libs(miss, null, "apk")
        val (apk, size) = found[skel] ?: return Libs(emptyList(), dir, "extracted")
        val outDir = File(ctx.noBackupFilesDir, "qnn-skel")
        val out = File(outDir, skel)
        val stamp = File(outDir, "$skel.stamp")
        val want = "$size:${File(apk).lastModified()}"
        if (!out.isFile || out.length() != size || !stamp.isFile || stamp.readText() != want) {
            outDir.mkdirs()
            val tmp = File(outDir, "$skel.tmp")
            java.util.zip.ZipFile(apk).use { z -> z.getInputStream(z.getEntry("lib/arm64-v8a/$skel")).use { i -> tmp.outputStream().use { o -> i.copyTo(o) } } }
            if (!tmp.renameTo(out)) { tmp.delete(); return Libs(listOf(skel), null, "extract_failed") }
            stamp.writeText(want)
        }
        return Libs(emptyList(), outDir, "apk+skel_copied")
    }

    @Volatile private var adspDir: String? = null

    /** DSP 侧按 ADSP_LIBRARY_PATH 找 skel。进程内只设一次；首次建会话之后再改无效。 */
    fun ensureAdspPath(dir: File) {
        if (adspDir != null) return
        synchronized(this) {
            if (adspDir != null) return
            Os.setenv("ADSP_LIBRARY_PATH", "${dir.absolutePath};/vendor/dsp/cdsp;/vendor/lib/rfsa/adsp;/system/lib/rfsa/adsp;/dsp", true)
            adspDir = dir.absolutePath
        }
    }

    class Options(
        val perfMode: String = "burst",
        /** QNN 分析：off / basic / detailed；非 off 时把逐算子耗时写入 profilingCsv */
        val profilingLevel: String = "off",
        val profilingCsv: File? = null,
        val verboseLog: Boolean = false,
        val cpuThreads: Int = 4,
    )

    fun open(ctx: Context, model: File, device: ExecDevice, o: Options = Options(), skelDir: File? = null): OrtSession {
        val so = OrtSession.SessionOptions()
        try {
            if (o.verboseLog) so.setSessionLogLevel(OrtLoggingLevel.ORT_LOGGING_LEVEL_VERBOSE)
            when (device) {
                ExecDevice.HTP -> {
                    ensureAdspPath(skelDir ?: prepareLibs(ctx, HTP_ARCH[socModel()] ?: error("soc_unsupported")).skelDir ?: error("runtime_libs_missing"))
                    so.addConfigEntry("session.disable_cpu_ep_fallback", "1")
                    val q = HashMap<String, String>()
                    q["backend_path"] = "libQnnHtp.so"
                    q["htp_performance_mode"] = o.perfMode
                    q["enable_htp_fp16_precision"] = "1"
                    if (o.profilingLevel != "off") {
                        q["profiling_level"] = o.profilingLevel
                        o.profilingCsv?.let { q["profiling_file_path"] = it.absolutePath }
                    }
                    so.addQnn(q)
                }
                ExecDevice.CPU -> {
                    so.setIntraOpNumThreads(o.cpuThreads)
                }
            }
            return env.createSession(model.absolutePath, so)
        } finally {
            so.close()
        }
    }
}
