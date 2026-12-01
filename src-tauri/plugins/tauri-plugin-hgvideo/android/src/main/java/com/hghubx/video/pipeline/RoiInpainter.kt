package com.hghubx.video.pipeline

import com.hghubx.video.frame.Frame
import com.hghubx.video.frame.IntRect
import com.hghubx.video.infer.InpaintBackend
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer

/** 逐帧 ROI 修补：只取遮罩附近的上下文窗口 → 缩放到模型输入 → 推理 → 仅把遮罩内像素羽化写回。
 *  遮罩外像素永不改动。前后处理目前在 CPU 上做（未做 GPU 零拷贝，耗时单独计入 stats）。 */
class RoiInpainter(private val backend: InpaintBackend) {
    class Stats {
        var inferences = 0; var reused = 0
        val inferMs = ArrayList<Double>()
        var preNs = 0L; var postNs = 0L; var inferNs = 0L
        fun pct(p: Double): Double {
            if (inferMs.isEmpty()) return -1.0
            val s = inferMs.sorted(); return s[(Math.ceil(p * s.size).toInt() - 1).coerceIn(0, s.size - 1)]
        }
    }

    /** 窗口边长 = 遮罩长边 × contextFactor：给模型足够的周边上下文 */
    var contextFactor = 3.0
    /** 时域复用（设计 §6.3）：窗口位置不变且周边亮度变化小于阈值时沿用上一次补丁，不重新推理 */
    var reuseEnabled = false
    var reuseMaxAge = 8
    var reuseThreshold = 2.5f

    private val n = backend.inputSize
    private val image: FloatBuffer = backend.input("image")
    private val mask: FloatBuffer = backend.input("mask")
    private val out: FloatBuffer = ByteBuffer.allocateDirect(3 * n * n * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()

    private class Cached(val win: IntRect, val hole: IntRect, val patch: FloatArray, val sig: FloatArray, var age: Int)
    private val cache = ArrayList<Cached>()
    private val sigNow = FloatArray(SIG * SIG)
    private val maskScratch = FloatArray(n * n)

    fun reset() { cache.clear() }

    /** 合并相交的矩形，避免同一块区域被推理两次。 */
    private fun merge(rects: List<IntRect>): List<IntRect> {
        val out = ArrayList(rects.filter { it.w > 0 && it.h > 0 })
        var changed = true
        while (changed) {
            changed = false
            loop@ for (i in out.indices) for (j in i + 1 until out.size) if (out[i].intersects(out[j])) {
                out[i] = out[i].union(out[j]); out.removeAt(j); changed = true; break@loop
            }
        }
        return out
    }

    fun window(frame: Frame, hole: IntRect): IntRect {
        val side = Math.ceil(maxOf(hole.w, hole.h) * contextFactor).toInt().coerceAtLeast(64)
        val ww = minOf(frame.width, side); val wh = minOf(frame.height, side)
        val x = (hole.x + hole.w / 2 - ww / 2).coerceIn(0, frame.width - ww)
        val y = (hole.y + hole.h / 2 - wh / 2).coerceIn(0, frame.height - wh)
        return IntRect(x, y, ww, wh)
    }

    fun process(frame: Frame, rects: List<IntRect>, dilatePx: Int, featherPx: Int, stats: Stats) {
        val live = ArrayList<Cached>()
        for (r in merge(rects.map { it.inflate(dilatePx, frame.width, frame.height) })) {
            val core = r
            val hole = r.inflate(featherPx, frame.width, frame.height)
            val win = window(frame, hole)

            var hit: Cached? = null
            if (reuseEnabled) {
                val c = cache.firstOrNull { it.win == win && it.hole == hole }
                if (c != null && c.age < reuseMaxAge) {
                    frame.readLumaTile(win, SIG, SIG, sigNow)
                    var d = 0f
                    for (i in sigNow.indices) d += Math.abs(sigNow[i] - c.sig[i])
                    if (d / sigNow.size < reuseThreshold) hit = c
                }
            }

            val patch: FloatArray
            if (hit != null) {
                hit.age++; stats.reused++
                patch = hit.patch
                live += hit
            } else {
                val t0 = System.nanoTime()
                frame.readWindow(win, n, image)
                fillMask(win, hole)
                val t1 = System.nanoTime()
                val dt = backend.run(out)
                stats.preNs += t1 - t0; stats.inferNs += dt; stats.inferences++
                if (stats.inferMs.size >= 240) stats.inferMs.removeAt(0)
                stats.inferMs += dt / 1e6
                patch = FloatArray(3 * n * n)
                out.rewind(); out.get(patch)
                if (reuseEnabled) {
                    val sig = FloatArray(SIG * SIG)
                    frame.readLumaTile(win, SIG, SIG, sig)
                    live += Cached(win, hole, patch, sig, 0)
                }
            }
            val t2 = System.nanoTime()
            composite(frame, win, hole, core, featherPx, patch)
            stats.postNs += System.nanoTime() - t2
        }
        cache.clear(); cache.addAll(live)
    }

    /** 模型空间遮罩：凡与 hole 有交叠的模型像素都置 1（向外取整，宁大勿小）。 */
    private fun fillMask(win: IntRect, hole: IntRect) {
        val x0 = Math.floor((hole.x - win.x).toDouble() * n / win.w).toInt().coerceIn(0, n)
        val x1 = Math.ceil((hole.right - win.x).toDouble() * n / win.w).toInt().coerceIn(0, n)
        val y0 = Math.floor((hole.y - win.y).toDouble() * n / win.h).toInt().coerceIn(0, n)
        val y1 = Math.ceil((hole.bottom - win.y).toDouble() * n / win.h).toInt().coerceIn(0, n)
        val m = maskScratch
        java.util.Arrays.fill(m, 0f)
        for (j in y0 until y1) java.util.Arrays.fill(m, j * n + x0, j * n + x1, 1f)
        mask.clear(); mask.put(m); mask.flip()
    }

    private fun composite(frame: Frame, win: IntRect, hole: IntRect, core: IntRect, feather: Int, patch: FloatArray) {
        val plane = n * n
        val sx = n.toFloat() / win.w; val sy = n.toFloat() / win.h
        for (y in hole.y until hole.bottom) {
            val v = ((y + 0.5f - win.y) * sy - 0.5f).coerceIn(0f, (n - 1).toFloat())
            val v0 = v.toInt(); val v1 = minOf(v0 + 1, n - 1); val wv = v - v0
            val dy = maxOf(core.y - y, y - (core.bottom - 1), 0)
            for (x in hole.x until hole.right) {
                val dx = maxOf(core.x - x, x - (core.right - 1), 0)
                val a = if (feather <= 0) 1f else (1f - maxOf(dx, dy).toFloat() / (feather + 1)).coerceIn(0f, 1f)
                if (a <= 0f) continue
                val u = ((x + 0.5f - win.x) * sx - 0.5f).coerceIn(0f, (n - 1).toFloat())
                val u0 = u.toInt(); val u1 = minOf(u0 + 1, n - 1); val wu = u - u0
                val i00 = v0 * n + u0; val i10 = v0 * n + u1; val i01 = v1 * n + u0; val i11 = v1 * n + u1
                val w00 = (1 - wu) * (1 - wv); val w10 = wu * (1 - wv); val w01 = (1 - wu) * wv; val w11 = wu * wv
                var r = (patch[i00] * w00 + patch[i10] * w10 + patch[i01] * w01 + patch[i11] * w11) * 255f
                var g = (patch[plane + i00] * w00 + patch[plane + i10] * w10 + patch[plane + i01] * w01 + patch[plane + i11] * w11) * 255f
                var b = (patch[2 * plane + i00] * w00 + patch[2 * plane + i10] * w10 + patch[2 * plane + i01] * w01 + patch[2 * plane + i11] * w11) * 255f
                if (a < 1f) {
                    val o = frame.rgb(x, y)
                    r = r * a + ((o shr 16) and 255) * (1 - a); g = g * a + ((o shr 8) and 255) * (1 - a); b = b * a + (o and 255) * (1 - a)
                }
                frame.setRgb(x, y, (r + 0.5f).toInt().coerceIn(0, 255), (g + 0.5f).toInt().coerceIn(0, 255), (b + 0.5f).toInt().coerceIn(0, 255))
            }
        }
    }

    companion object {
        private const val SIG = 24

        /** 无模型基线：用洞四周边界像素按距离反比插值填充。只作画质对照与无 NPU 时的回退，不是 L0 着色器本身。 */
        fun edgeFill(frame: Frame, rects: List<IntRect>, dilatePx: Int) {
            for (r0 in rects) {
                val r = r0.inflate(dilatePx, frame.width, frame.height)
                if (r.w <= 0 || r.h <= 0) continue
                val lx = (r.x - 1).coerceAtLeast(0); val rx = r.right.coerceAtMost(frame.width - 1)
                val ty = (r.y - 1).coerceAtLeast(0); val by = r.bottom.coerceAtMost(frame.height - 1)
                for (y in r.y until r.bottom) for (x in r.x until r.right) {
                    val wl = 1f / (x - lx + 1); val wr = 1f / (rx - x + 1); val wt = 1f / (y - ty + 1); val wb = 1f / (by - y + 1)
                    val l = frame.rgb(lx, y); val rr = frame.rgb(rx, y); val t = frame.rgb(x, ty); val b = frame.rgb(x, by)
                    val ws = wl + wr + wt + wb
                    fun ch(s: Int) = ((((l shr s) and 255) * wl + ((rr shr s) and 255) * wr + ((t shr s) and 255) * wt + ((b shr s) and 255) * wb) / ws + 0.5f).toInt().coerceIn(0, 255)
                    frame.setRgb(x, y, ch(16), ch(8), ch(0))
                }
            }
        }
    }
}
