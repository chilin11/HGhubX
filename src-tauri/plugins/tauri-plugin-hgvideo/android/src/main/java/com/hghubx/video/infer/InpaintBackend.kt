package com.hghubx.video.infer

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtSession
import android.content.Context
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer

/** 推理后端（设计 §5.4）。输入输出都是 NCHW float32、0–1；遮罩 1 表示待修补。 */
interface InpaintBackend {
    /** "npu_qnn_htp"；对照用的 CPU 后端为 "cpu_ort"，不得当作 NPU 上报 */
    val id: String
    val inputSize: Int
    /** 调用方直接往里写的输入缓冲（按清单顺序命名） */
    fun input(name: String): FloatBuffer
    /** 同步执行一次，结果拷入 out（容量须 ≥ 输出元素数）。返回推理耗时（纳秒，不含拷贝）。 */
    fun run(out: FloatBuffer): Long
    fun setPerfMode(mode: String)
    fun release()
}

/** ONNX Runtime 会话封装。device=HTP 时走 QNN EP 且禁用 CPU 回退。 */
class OrtBackend(
    private val ctx: Context,
    private val modelDir: File,
    val manifest: ModelManifest,
    val device: ExecDevice,
    private val options: OrtRuntime.Options = OrtRuntime.Options(),
    private val skelDir: File? = null,
) : InpaintBackend {
    override val id: String = if (device == ExecDevice.HTP) "npu_qnn_htp" else "cpu_ort"
    override val inputSize: Int get() = manifest.inputSize

    private var session: OrtSession? = null
    private val buffers = LinkedHashMap<String, FloatBuffer>()
    private val tensors = LinkedHashMap<String, OnnxTensor>()
    private var perfMode: String = options.perfMode
    val outputCount: Int get() = manifest.outputShape.fold(1) { a, b -> a * b }

    /** 建会话（HTP 首次会触发设备端图编译，可能耗时数秒到数十秒，须在后台线程调用）。失败抛异常。 */
    fun open() {
        check(session == null) { "backend already open" }
        try {
            session = OrtRuntime.open(ctx, File(modelDir, manifest.entry), device, options, skelDir)
            for (spec in manifest.inputs) {
                val buf = ByteBuffer.allocateDirect(spec.count * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()
                buffers[spec.name] = buf
                // 直接缓冲不拷贝：之后改缓冲内容即改张量内容
                tensors[spec.name] = OnnxTensor.createTensor(OrtRuntime.env, buf, LongArray(spec.shape.size) { spec.shape[it].toLong() })
            }
        } catch (e: Throwable) {
            release()
            throw e
        }
    }

    override fun input(name: String): FloatBuffer = buffers[name] ?: error("no input $name")

    override fun run(out: FloatBuffer): Long {
        val s = session ?: error("backend not open")
        val ro = if (device == ExecDevice.HTP && perfMode != options.perfMode)
            OrtSession.RunOptions().also { it.addRunConfigEntry("qnn.htp_perf_mode", perfMode) } else null
        try {
            val t0 = System.nanoTime()
            val res = if (ro != null) s.run(tensors, ro) else s.run(tensors)
            val dt = System.nanoTime() - t0
            res.use {
                val t = it.get(manifest.outputName).orElseThrow { IllegalStateException("no output") } as OnnxTensor
                out.clear()
                out.put(t.floatBuffer)
                out.flip()
            }
            return dt
        } finally {
            ro?.close()
        }
    }

    /** burst / balanced / high_performance / power_saver 等，作为每次 run 的 QNN 提示。功耗效果未实测。 */
    override fun setPerfMode(mode: String) { perfMode = mode }

    override fun release() {
        tensors.values.forEach { runCatching { it.close() } }
        tensors.clear(); buffers.clear()
        runCatching { session?.close() }
        session = null
    }
}
