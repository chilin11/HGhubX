package com.hghubx.video.frame

import java.nio.FloatBuffer

/** 整数像素矩形，右下开区间。 */
data class IntRect(val x: Int, val y: Int, val w: Int, val h: Int) {
    val right: Int get() = x + w
    val bottom: Int get() = y + h
    fun inflate(px: Int, maxW: Int, maxH: Int): IntRect {
        val x0 = (x - px).coerceAtLeast(0); val y0 = (y - px).coerceAtLeast(0)
        val x1 = (right + px).coerceAtMost(maxW); val y1 = (bottom + px).coerceAtMost(maxH)
        return IntRect(x0, y0, (x1 - x0).coerceAtLeast(0), (y1 - y0).coerceAtLeast(0))
    }
    fun intersects(o: IntRect) = x < o.right && o.x < right && y < o.bottom && o.y < bottom
    fun union(o: IntRect): IntRect {
        val x0 = minOf(x, o.x); val y0 = minOf(y, o.y)
        return IntRect(x0, y0, maxOf(right, o.right) - x0, maxOf(bottom, o.bottom) - y0)
    }
    fun iou(o: IntRect): Double {
        val iw = (minOf(right, o.right) - maxOf(x, o.x)).coerceAtLeast(0)
        val ih = (minOf(bottom, o.bottom) - maxOf(y, o.y)).coerceAtLeast(0)
        val inter = iw.toDouble() * ih
        val uni = w.toDouble() * h + o.w.toDouble() * o.h - inter
        return if (uni <= 0) 0.0 else inter / uni
    }
}

/** 归一化矩形（0–1，相对解码后宽高），与前端 src/watermark/types.ts 的 Rect 一致。 */
data class NormRect(val x: Double, val y: Double, val w: Double, val h: Double) {
    fun toPixels(fw: Int, fh: Int): IntRect {
        val x0 = Math.floor(x * fw).toInt().coerceIn(0, fw); val y0 = Math.floor(y * fh).toInt().coerceIn(0, fh)
        val x1 = Math.ceil((x + w) * fw).toInt().coerceIn(0, fw); val y1 = Math.ceil((y + h) * fh).toInt().coerceIn(0, fh)
        return IntRect(x0, y0, x1 - x0, y1 - y0)
    }
}

/** 一帧画面。处理只触碰遮罩附近的窗口，整帧其余像素原样保留。 */
abstract class Frame(val width: Int, val height: Int) {
    /** 0xRRGGBB */
    abstract fun rgb(x: Int, y: Int): Int
    abstract fun setRgb(x: Int, y: Int, r: Int, g: Int, b: Int)
    /** 亮度 0–255 */
    abstract fun luma(x: Int, y: Int): Float

    private var scratch = FloatArray(0)
    private var rowA = IntArray(0)
    private var rowB = IntArray(0)

    /** 取一行里 [x0, x0+count) 的像素（0xRRGGBB）。子类可覆盖成无虚调用的批量版本。 */
    protected open fun readRow(y: Int, x0: Int, count: Int, dst: IntArray) {
        for (i in 0 until count) dst[i] = rgb(x0 + i, y)
    }

    /** 把窗口 win 双线性重采样成 n×n，写成 NCHW float（0–1）。 */
    fun readWindow(win: IntRect, n: Int, dst: FloatBuffer) {
        val plane = n * n
        if (scratch.size < 3 * plane) scratch = FloatArray(3 * plane)
        if (rowA.size < win.w) { rowA = IntArray(win.w); rowB = IntArray(win.w) }
        val out = scratch
        val sx = win.w.toFloat() / n; val sy = win.h.toFloat() / n
        val xi0 = IntArray(n); val xi1 = IntArray(n); val xw = FloatArray(n)
        for (i in 0 until n) {
            val fx = ((i + 0.5f) * sx - 0.5f).coerceIn(0f, (win.w - 1).toFloat())
            xi0[i] = fx.toInt(); xi1[i] = minOf(xi0[i] + 1, win.w - 1); xw[i] = fx - xi0[i]
        }
        var ra = rowA; var rb = rowB
        var ya = -1; var yb = -1
        val k = 1f / 255f
        for (j in 0 until n) {
            val fy = ((j + 0.5f) * sy - 0.5f).coerceIn(0f, (win.h - 1).toFloat())
            val y0 = fy.toInt(); val y1 = minOf(y0 + 1, win.h - 1); val wy = fy - y0
            // 相邻输出行常共用源行：只在源行变化时重读
            if (ya != y0) {
                if (yb == y0) { val t = ra; ra = rb; rb = t; yb = ya; ya = y0 } else { readRow(win.y + y0, win.x, win.w, ra); ya = y0 }
            }
            if (y1 != y0 && yb != y1) { readRow(win.y + y1, win.x, win.w, rb); yb = y1 }
            val r1 = if (y1 == y0) ra else rb
            val o = j * n
            for (i in 0 until n) {
                val a = ra[xi0[i]]; val b = ra[xi1[i]]; val c = r1[xi0[i]]; val d = r1[xi1[i]]
                val wx = xw[i]
                val w00 = (1 - wx) * (1 - wy); val w10 = wx * (1 - wy); val w01 = (1 - wx) * wy; val w11 = wx * wy
                out[o + i] = (((a shr 16) and 255) * w00 + ((b shr 16) and 255) * w10 + ((c shr 16) and 255) * w01 + ((d shr 16) and 255) * w11) * k
                out[plane + o + i] = (((a shr 8) and 255) * w00 + ((b shr 8) and 255) * w10 + ((c shr 8) and 255) * w01 + ((d shr 8) and 255) * w11) * k
                out[2 * plane + o + i] = ((a and 255) * w00 + (b and 255) * w10 + (c and 255) * w01 + (d and 255) * w11) * k
            }
        }
        dst.clear(); dst.put(out, 0, 3 * plane); dst.flip()
    }

    /** 区域 r 的亮度按盒式平均降采样成 tw×th（移动水印检测用的小图）。 */
    fun readLumaTile(r: IntRect, tw: Int, th: Int, dst: FloatArray) {
        for (j in 0 until th) {
            val y0 = r.y + j * r.h / th; val y1 = maxOf(y0 + 1, r.y + (j + 1) * r.h / th)
            for (i in 0 until tw) {
                val x0 = r.x + i * r.w / tw; val x1 = maxOf(x0 + 1, r.x + (i + 1) * r.w / tw)
                var s = 0f; var n = 0
                var y = y0
                while (y < y1) {
                    var x = x0
                    while (x < x1) { s += luma(x.coerceAtMost(width - 1), y.coerceAtMost(height - 1)); n++; x++ }
                    y++
                }
                dst[j * tw + i] = s / n
            }
        }
    }
}

/** RGBA8888，行主序。合成数据与单帧测试用。 */
class RgbaFrame(width: Int, height: Int, val data: ByteArray = ByteArray(width * height * 4)) : Frame(width, height) {
    override fun rgb(x: Int, y: Int): Int {
        val o = (y * width + x) * 4
        return ((data[o].toInt() and 255) shl 16) or ((data[o + 1].toInt() and 255) shl 8) or (data[o + 2].toInt() and 255)
    }
    override fun setRgb(x: Int, y: Int, r: Int, g: Int, b: Int) {
        val o = (y * width + x) * 4
        data[o] = r.toByte(); data[o + 1] = g.toByte(); data[o + 2] = b.toByte(); data[o + 3] = -1
    }
    override fun luma(x: Int, y: Int): Float {
        val o = (y * width + x) * 4
        return 0.299f * (data[o].toInt() and 255) + 0.587f * (data[o + 1].toInt() and 255) + 0.114f * (data[o + 2].toInt() and 255)
    }
    override fun readRow(y: Int, x0: Int, count: Int, dst: IntArray) {
        var o = (y * width + x0) * 4
        for (i in 0 until count) {
            dst[i] = ((data[o].toInt() and 255) shl 16) or ((data[o + 1].toInt() and 255) shl 8) or (data[o + 2].toInt() and 255)
            o += 4
        }
    }
    fun copy() = RgbaFrame(width, height, data.copyOf())
}

/** 平面 YUV 4:2:0。默认保留自测的 BT.601 limited；播放按视频声明选择 SDR 601/709。 */
class I420Frame(width: Int, height: Int, val bt709: Boolean = false, val fullRange: Boolean = false) : Frame(width, height) {
    private val kr = if (bt709) 0.2126f else 0.299f
    private val kb = if (bt709) 0.0722f else 0.114f
    private val kg = 1f - kr - kb
    val yOffset = if (fullRange) 0f else 16f
    val yScale = if (fullRange) 1f else 255f / 219f
    private val uvScale = if (fullRange) 1f else 255f / 224f
    val rv = 2f * (1f - kr) * uvScale
    val bu = 2f * (1f - kb) * uvScale
    val gu = -2f * kb * (1f - kb) / kg * uvScale
    val gv = -2f * kr * (1f - kr) / kg * uvScale
    val cw = (width + 1) / 2
    val ch = (height + 1) / 2
    val y = ByteArray(width * height)
    val u = ByteArray(cw * ch)
    val v = ByteArray(cw * ch)

    override fun rgb(x: Int, y: Int): Int {
        val yy = (this.y[y * width + x].toInt() and 255) - yOffset
        val co = (y shr 1) * cw + (x shr 1)
        val uu = (u[co].toInt() and 255) - 128; val vv = (v[co].toInt() and 255) - 128
        val c = yScale * yy
        val r = (c + rv * vv).toInt().coerceIn(0, 255)
        val g = (c + gu * uu + gv * vv).toInt().coerceIn(0, 255)
        val b = (c + bu * uu).toInt().coerceIn(0, 255)
        return (r shl 16) or (g shl 8) or b
    }

    /** 亮度逐像素写；色度按 2×2 块共享，块内以最后写入的像素为准（近似，未做块平均）。 */
    override fun setRgb(x: Int, y: Int, r: Int, g: Int, b: Int) {
        val l = kr * r + kg * g + kb * b
        this.y[y * width + x] = (yOffset + l / yScale + 0.5f).toInt().coerceIn(0, 255).toByte()
        val co = (y shr 1) * cw + (x shr 1)
        u[co] = (128 + (b - l) / bu + 0.5f).toInt().coerceIn(0, 255).toByte()
        v[co] = (128 + (r - l) / rv + 0.5f).toInt().coerceIn(0, 255).toByte()
    }

    override fun luma(x: Int, y: Int): Float = ((this.y[y * width + x].toInt() and 255) - yOffset) * yScale

    override fun readRow(y: Int, x0: Int, count: Int, dst: IntArray) {
        val yo = y * width; val co = (y shr 1) * cw
        for (i in 0 until count) {
            val x = x0 + i
            val c = yScale * ((this.y[yo + x].toInt() and 255) - yOffset)
            val uu = (u[co + (x shr 1)].toInt() and 255) - 128; val vv = (v[co + (x shr 1)].toInt() and 255) - 128
            val r = (c + rv * vv).toInt().coerceIn(0, 255)
            val g = (c + gu * uu + gv * vv).toInt().coerceIn(0, 255)
            val b = (c + bu * uu).toInt().coerceIn(0, 255)
            dst[i] = (r shl 16) or (g shl 8) or b
        }
    }
}
