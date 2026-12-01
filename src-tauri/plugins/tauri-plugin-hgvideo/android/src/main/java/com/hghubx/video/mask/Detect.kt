package com.hghubx.video.mask

import com.hghubx.video.frame.NormRect

/* 移动水印的检测与跟踪（设计 §6.2）。与前端 src/watermark/detect.ts 同算法、同阈值：
 * 降采样亮度 → 梯度幅值 → 归一化互相关。全部在 CPU 上对几十×几十像素的小图做，不需要模型，也不用 NPU。 */

class GradTemplate(val w: Int, val h: Int, val data: FloatArray)

class Match(val score: Float, val fx: Float, val fy: Float)

object Detect {
    const val THR_ON = 0.55f
    const val THR_OFF = 0.35f
    const val LOST_AFTER = 3
    const val SWITCH_PAD = 3

    /** 模板尺寸：面积约 384 像素，单边 6–64。 */
    fun templateSize(rect: NormRect, videoW: Int, videoH: Int): Pair<Int, Int> {
        val wpx = maxOf(1.0, rect.w * videoW); val hpx = maxOf(1.0, rect.h * videoH)
        val s = minOf(1.0, Math.sqrt(384 / (wpx * hpx)))
        fun clamp(v: Double) = Math.round(v).toInt().coerceIn(6, 64)
        return clamp(wpx * s) to clamp(hpx * s)
    }

    /** 跟踪搜索窗口的回读尺寸：逐轴按模板的缩放比例。 */
    fun searchTileSize(win: NormRect, ref: NormRect, t: GradTemplate, videoW: Int, videoH: Int): Pair<Int, Int> {
        val sx = t.w / maxOf(1e-6, ref.w * videoW); val sy = t.h / maxOf(1e-6, ref.h * videoH)
        return maxOf(t.w, Math.round(win.w * videoW * sx).toInt()) to maxOf(t.h, Math.round(win.h * videoH * sy).toInt())
    }

    /** 中心差分梯度幅值 |gx|+|gy|，边界一圈为 0。 */
    fun gradient(lum: FloatArray, w: Int, h: Int): FloatArray {
        val g = FloatArray(w * h)
        for (y in 1 until h - 1) for (x in 1 until w - 1) {
            val i = y * w + x
            g[i] = Math.abs(lum[i + 1] - lum[i - 1]) + Math.abs(lum[i + w] - lum[i - w])
        }
        return g
    }

    fun toTemplate(lum: FloatArray, w: Int, h: Int): GradTemplate {
        val g = gradient(lum, w, h)
        var mx = 1f
        for (v in g) if (v > mx) mx = v
        return GradTemplate(w, h, FloatArray(g.size) { Math.round(g[it] / mx * 255f).toFloat() })
    }

    /** 在窗口梯度图上滑动模板，返回最大归一化互相关及亚像素位置（只用模板内部，避开边界差分）。 */
    fun matchTemplate(win: FloatArray, ww: Int, wh: Int, t: GradTemplate): Match {
        val tw = t.w; val th = t.h
        if (ww < tw || wh < th) return Match(-1f, 0f, 0f)
        var tm = 0f; var n = 0
        for (y in 1 until th - 1) for (x in 1 until tw - 1) { tm += t.data[y * tw + x]; n++ }
        if (n == 0) return Match(-1f, 0f, 0f)
        tm /= n
        val tz = FloatArray(tw * th)
        var tss = 0f
        for (y in 1 until th - 1) for (x in 1 until tw - 1) { val v = t.data[y * tw + x] - tm; tz[y * tw + x] = v; tss += v * v }
        if (tss < 1e-6f) return Match(-1f, 0f, 0f)
        val nx = ww - tw + 1; val ny = wh - th + 1
        val scores = FloatArray(nx * ny)
        var best = -1f; var bx = 0; var by = 0
        for (oy in 0 until ny) for (ox in 0 until nx) {
            var s = 0f; var sw = 0f; var sww = 0f
            for (y in 1 until th - 1) {
                val row = (oy + y) * ww + ox; val trow = y * tw
                for (x in 1 until tw - 1) { val v = win[row + x]; s += v * tz[trow + x]; sw += v; sww += v * v }
            }
            val varW = sww - (sw * sw) / n
            val sc = if (varW > 1e-6f) s / Math.sqrt((varW * tss).toDouble()).toFloat() else 0f
            scores[oy * nx + ox] = sc
            if (sc > best) { best = sc; bx = ox; by = oy }
        }
        var fx = bx.toFloat(); var fy = by.toFloat()
        if (bx > 0 && bx < nx - 1) {
            val l = scores[by * nx + bx - 1]; val c = scores[by * nx + bx]; val r = scores[by * nx + bx + 1]; val d = l - 2 * c + r
            if (d < 0) fx = bx + ((l - r) / (2 * d)).coerceIn(-0.5f, 0.5f)
        }
        if (by > 0 && by < ny - 1) {
            val u = scores[(by - 1) * nx + bx]; val c = scores[by * nx + bx]; val b = scores[(by + 1) * nx + bx]; val d = u - 2 * c + b
            if (d < 0) fy = by + ((u - b) / (2 * d)).coerceIn(-0.5f, 0.5f)
        }
        return Match(best, fx, fy)
    }

    /** 区域向外扩 pad 个模板像素（归一化坐标，裁到画面内）。 */
    fun padRect(r: NormRect, t: GradTemplate, pad: Int): NormRect {
        val px = r.w / t.w * pad; val py = r.h / t.h * pad
        val x0 = maxOf(0.0, r.x - px); val y0 = maxOf(0.0, r.y - py)
        val x1 = minOf(1.0, r.x + r.w + px); val y1 = minOf(1.0, r.y + r.h + py)
        return NormRect(x0, y0, x1 - x0, y1 - y0)
    }
}

/** 位置轮换：每个候选位置维护“在/不在”，带迟滞。尚未检测过时全部候选都盖，保证不漏。 */
class SwitchingDetector(private val count: Int, private val holdFrames: Int) {
    private val present = BooleanArray(count)
    private val lowRun = IntArray(count)
    private var seen = false
    fun update(scores: FloatArray) {
        seen = true
        for (i in 0 until count) {
            val s = scores.getOrElse(i) { 0f }
            if (s >= Detect.THR_ON) { present[i] = true; lowRun[i] = 0 }
            else if (s < Detect.THR_OFF) { lowRun[i]++; if (lowRun[i] >= holdFrames) present[i] = false }
            else lowRun[i] = 0
        }
    }
    fun active(): BooleanArray = if (seen) present.copyOf() else BooleanArray(count) { true }
}

/** 连续跟踪：恒速预测 + 窗口内模板匹配；连续丢失后按网格轮巡全画面。 */
class Tracker(val ref: NormRect, private val searchPx: Int) {
    var state: String = "searching"; private set
    private var px = ref.x; private var py = ref.y
    private var vx = 0.0; private var vy = 0.0
    private var lastT = -1.0
    private var misses = 0
    private var sweep = 0

    fun predict(t: Double): NormRect {
        val dt = if (lastT >= 0) (t - lastT).coerceIn(0.0, 1.0) else 0.0
        return NormRect((px + vx * dt).coerceIn(0.0, 1 - ref.w), (py + vy * dt).coerceIn(0.0, 1 - ref.h), ref.w, ref.h)
    }

    fun window(t: Double, vw: Int, vh: Int): NormRect {
        val sx = searchPx.toDouble() / vw; val sy = searchPx.toDouble() / vh
        var c = predict(t)
        if (state == "lost") {
            val stepX = maxOf(ref.w, 2 * sx); val stepY = maxOf(ref.h, 2 * sy)
            val cols = maxOf(1, Math.ceil((1 - ref.w) / stepX).toInt() + 1); val rows = maxOf(1, Math.ceil((1 - ref.h) / stepY).toInt() + 1)
            val k = sweep++ % (cols * rows)
            c = NormRect(minOf(1 - ref.w, (k % cols) * stepX), minOf(1 - ref.h, (k / cols) * stepY), ref.w, ref.h)
        }
        val x0 = maxOf(0.0, c.x - sx); val y0 = maxOf(0.0, c.y - sy)
        val x1 = minOf(1.0, c.x + c.w + sx); val y1 = minOf(1.0, c.y + c.h + sy)
        return NormRect(x0, y0, x1 - x0, y1 - y0)
    }

    fun update(t: Double, win: NormRect, m: Match, tileW: Int, tileH: Int) {
        if (m.score >= Detect.THR_ON || (state == "locked" && m.score >= Detect.THR_OFF)) {
            val nx = win.x + m.fx / tileW * win.w; val ny = win.y + m.fy / tileH * win.h
            if (state == "locked" && lastT >= 0 && t > lastT) {
                val dt = t - lastT
                vx = 0.5 * vx + 0.5 * ((nx - px) / dt); vy = 0.5 * vy + 0.5 * ((ny - py) / dt)
            } else { vx = 0.0; vy = 0.0 }
            px = nx; py = ny; lastT = t; misses = 0; state = "locked"
        } else {
            misses++
            if (state != "lost") state = if (misses >= Detect.LOST_AFTER) "lost" else "searching"
        }
    }

    /** 锁定或短暂搜索时按预测位置盖；判定丢失后直通不处理。 */
    fun activeRect(t: Double): NormRect? = if (state == "lost") null else predict(t)
}
