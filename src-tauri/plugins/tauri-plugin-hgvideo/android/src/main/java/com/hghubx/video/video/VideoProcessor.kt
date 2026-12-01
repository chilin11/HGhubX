package com.hghubx.video.video

import android.media.MediaExtractor
import com.hghubx.video.frame.I420Frame
import com.hghubx.video.infer.InpaintBackend
import com.hghubx.video.mask.MaskProvider
import com.hghubx.video.mask.MaskSpec
import com.hghubx.video.pipeline.RoiInpainter
import org.json.JSONObject
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/** 离线处理一段自有素材：解码 → 逐帧遮罩（固定/轮换/跟踪）→ NPU 修补 → 重新编码为 H.264 MP4。
 *  这是导出（非实时播放）路径：处理速度由实测决定，不承诺实时。
 *  backend 为 null 时退化为边界插值填充（无模型、无 NPU），结果里的 backend 字段如实反映。 */
class VideoProcessor(private val backend: InpaintBackend?, private val spec: MaskSpec) {
    class Result(
        val frames: Int, val wallMs: Double, val mediaMs: Double, val backend: String,
        val inferences: Int, val reused: Int, val inferP50Ms: Double, val inferP95Ms: Double,
        val preMsPerInfer: Double, val postMsPerFrame: Double, val detectMsPerFrame: Double,
        val framesWithMask: Int, val lostFrames: Int,
        val width: Int, val height: Int, val decoder: String, val encoder: String,
        val audioTracksInSource: Int, val audioTracksCopied: Int, val cancelled: Boolean,
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            fun r(v: Double) = Math.round(v * 100.0) / 100.0
            put("frames", frames); put("wallMs", r(wallMs)); put("mediaMs", r(mediaMs))
            put("processFps", r(if (wallMs > 0) frames * 1000.0 / wallMs else 0.0))
            put("speedVsRealtime", r(if (wallMs > 0) mediaMs / wallMs else 0.0))
            put("backend", backend); put("inferences", inferences); put("reused", reused)
            put("inferP50Ms", r(inferP50Ms)); put("inferP95Ms", r(inferP95Ms))
            put("preMsPerInfer", r(preMsPerInfer)); put("postMsPerFrame", r(postMsPerFrame)); put("detectMsPerFrame", r(detectMsPerFrame))
            put("framesWithMask", framesWithMask); put("lostFrames", lostFrames)
            put("size", "${width}x$height"); put("decoder", decoder); put("encoder", encoder)
            put("audioTracksInSource", audioTracksInSource); put("audioTracksCopied", audioTracksCopied); put("cancelled", cancelled)
        }
    }

    var reuse = true
    /** 是否把源文件的音轨样本原样拷进输出（只是字节拷贝，不解码、不播放） */
    var copyAudio = true

    fun process(
        openReader: () -> Mp4VideoReader, openAudio: (() -> MediaExtractor)?, out: File,
        cancel: AtomicBoolean = AtomicBoolean(false), progress: (Double) -> Unit = {},
    ): Result {
        val reader = openReader()
        var writer: Mp4VideoWriter? = null
        try {
            val vi = reader.info
            if (vi.rotation != 0 && spec !is MaskSpec.Fixed) throw IllegalArgumentException("unsupported_rotation")
            val provider = MaskProvider(rotate(spec, vi.rotation))
            val inpainter = backend?.let { RoiInpainter(it).also { r -> r.reuseEnabled = reuse } }
            val stats = RoiInpainter.Stats()
            val bitrate = if (vi.bitrate > 0) vi.bitrate else (vi.width.toLong() * vi.height * vi.frameRate * 0.12).toInt().coerceIn(1_000_000, 40_000_000)
            writer = Mp4VideoWriter(out, vi.width, vi.height, vi.frameRate, bitrate, vi.rotation,
                if (copyAudio && vi.audioTracks > 0) openAudio else null)
            val frame = I420Frame(vi.width, vi.height)
            var frames = 0; var withMask = 0; var lost = 0; var detectNs = 0L; var lastPts = 0L
            var tracked = spec is MaskSpec.Tracked && !provider.hasTemplate
            val t0 = System.nanoTime()
            while (!cancel.get()) {
                val pts = reader.next(frame)
                if (pts < 0) break
                val t = pts / 1e6
                // 跟踪遮罩没带模板时，在标注时刻的那一帧上现场采集；此前的帧无从定位，直通
                if (tracked && t + 1e-6 >= (spec as MaskSpec.Tracked).atSeconds) { provider.captureTemplate(frame); tracked = false }
                val d0 = System.nanoTime()
                val rects = provider.rects(frame, t)
                detectNs += System.nanoTime() - d0
                if (provider.trackState == "lost") lost++
                if (rects.isNotEmpty()) {
                    withMask++
                    if (inpainter != null) inpainter.process(frame, rects, provider.dilatePx, provider.featherPx, stats)
                    else RoiInpainter.edgeFill(frame, rects, provider.dilatePx)
                }
                writer.write(frame, pts)
                frames++; lastPts = pts
                if (vi.durationUs > 0 && frames % 15 == 0) progress((pts.toDouble() / vi.durationUs).coerceIn(0.0, 1.0))
            }
            writer.finish()
            val wall = (System.nanoTime() - t0) / 1e6
            return Result(
                frames, wall, if (vi.durationUs > 0) vi.durationUs / 1e3 else lastPts / 1e3, backend?.id ?: "cpu_edge_fill",
                stats.inferences, stats.reused, stats.pct(0.5), stats.pct(0.95),
                stats.preNs / 1e6 / maxOf(1, stats.inferences), stats.postNs / 1e6 / maxOf(1, frames), detectNs / 1e6 / maxOf(1, frames),
                withMask, lost, vi.width, vi.height, reader.decoderName, writer.encoderName,
                vi.audioTracks, writer.audioTracksCopied, cancel.get(),
            )
        } finally {
            runCatching { writer?.close() }
            reader.close()
        }
    }

    /** 遮罩坐标是相对“显示方向”的；解码帧未旋转，固定矩形按旋转角换算回去。 */
    private fun rotate(s: MaskSpec, rotation: Int): MaskSpec {
        if (rotation == 0 || s !is MaskSpec.Fixed) return s
        val rects = s.rects.map { r ->
            when (((rotation % 360) + 360) % 360) {
                90 -> com.hghubx.video.frame.NormRect(r.y, 1 - r.x - r.w, r.h, r.w)
                180 -> com.hghubx.video.frame.NormRect(1 - r.x - r.w, 1 - r.y - r.h, r.w, r.h)
                270 -> com.hghubx.video.frame.NormRect(1 - r.y - r.h, r.x, r.h, r.w)
                else -> r
            }
        }
        return MaskSpec.Fixed(rects, s.dilatePx, s.featherPx, s.ranges)
    }
}
