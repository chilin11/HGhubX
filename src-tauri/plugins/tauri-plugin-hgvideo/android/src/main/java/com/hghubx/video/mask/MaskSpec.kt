package com.hghubx.video.mask

import com.hghubx.video.frame.Frame
import com.hghubx.video.frame.IntRect
import com.hghubx.video.frame.NormRect
import org.json.JSONArray
import org.json.JSONObject

/** 遮罩契约（设计 §5.1），JSON 形态与前端 src/watermark/types.ts 的 MaskSpec 一致。 */
sealed class MaskSpec(val dilatePx: Int, val featherPx: Int) {
    class Fixed(val rects: List<NormRect>, dilatePx: Int, featherPx: Int, val ranges: List<Pair<Double, Double>>?) : MaskSpec(dilatePx, featherPx)
    class Switching(val candidates: List<NormRect>, dilatePx: Int, featherPx: Int, val holdFrames: Int, val template: GradTemplate?) : MaskSpec(dilatePx, featherPx)
    class Tracked(val ref: NormRect, val atSeconds: Double, val grad: GradTemplate?, val searchPx: Int, dilatePx: Int, featherPx: Int) : MaskSpec(dilatePx, featherPx)

    companion object {
        const val MAX_RECTS = 8

        fun parse(j: JSONObject): MaskSpec {
            val dilate = j.optInt("dilatePx", 0).coerceIn(0, 64)
            val feather = j.optInt("featherPx", 0).coerceIn(0, 64)
            return when (val kind = j.getString("kind")) {
                "fixed" -> {
                    val ranges = j.optJSONArray("ranges")?.let { a ->
                        (0 until a.length()).map { a.getJSONObject(it).let { r -> r.getDouble("from") to r.getDouble("to") } }
                    }
                    Fixed(rects(j.getJSONArray("rects")), dilate, feather, ranges)
                }
                "switching" -> Switching(rects(j.getJSONArray("candidates")), dilate, feather,
                    j.optInt("holdFrames", 3).coerceIn(1, 120), j.optJSONObject("template")?.let(::template))
                "tracked" -> {
                    val t = j.getJSONObject("template")
                    Tracked(rect(t.getJSONObject("ref")), t.optDouble("atSeconds", 0.0), t.optJSONObject("grad")?.let(::template),
                        j.optInt("searchPx", 48).coerceIn(4, 512), dilate, feather)
                }
                else -> throw IllegalArgumentException("unknown mask kind $kind")
            }
        }

        private fun rect(o: JSONObject): NormRect {
            val x = o.getDouble("x"); val y = o.getDouble("y"); val w = o.getDouble("w"); val h = o.getDouble("h")
            require(x.isFinite() && y.isFinite() && w.isFinite() && h.isFinite() && x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1.0001 && y + h <= 1.0001) { "rect out of range" }
            return NormRect(x, y, w, h)
        }

        private fun rects(a: JSONArray): List<NormRect> {
            require(a.length() in 1..MAX_RECTS) { "rect count ${a.length()}" }
            return (0 until a.length()).map { rect(a.getJSONObject(it)) }
        }

        private fun template(o: JSONObject): GradTemplate {
            val w = o.getInt("w"); val h = o.getInt("h"); val d = o.getJSONArray("data")
            require(w in 3..64 && h in 3..64 && d.length() == w * h) { "bad template" }
            return GradTemplate(w, h, FloatArray(w * h) { d.getDouble(it).toFloat() })
        }
    }
}

/** 从一帧画面的指定区域采集梯度模板（与前端 captureTemplateFromVideo 同尺寸规则）。 */
fun captureGradTemplate(frame: Frame, rect: NormRect): GradTemplate {
    val (tw, th) = Detect.templateSize(rect, frame.width, frame.height)
    val l = FloatArray(tw * th)
    frame.readLumaTile(rect.toPixels(frame.width, frame.height), tw, th, l)
    return Detect.toTemplate(l, tw, th)
}

/** 逐帧给出当前生效的遮罩矩形（像素）。固定 / 位置轮换 / 连续跟踪三种实现（设计 §6）。 */
class MaskProvider(private val spec: MaskSpec) {
    /** none（非跟踪）/ searching / locked / lost */
    var trackState: String = "none"; private set
    /** 最近一次检测的最高分，供诊断 */
    var lastScore: Float = -1f; private set

    private val switching = (spec as? MaskSpec.Switching)?.let { SwitchingDetector(it.candidates.size, it.holdFrames) }
    private val tracker = (spec as? MaskSpec.Tracked)?.let { Tracker(it.ref, it.searchPx) }
    private var trackTemplate: GradTemplate? = (spec as? MaskSpec.Tracked)?.grad
    private var lum = FloatArray(0)

    private fun tile(frame: Frame, r: NormRect, tw: Int, th: Int): FloatArray {
        if (lum.size < tw * th) lum = FloatArray(tw * th)
        frame.readLumaTile(r.toPixels(frame.width, frame.height), tw, th, lum)
        return Detect.gradient(lum, tw, th)
    }

    /** 在参考帧上采集跟踪模板（遮罩没带 grad 时用）。 */
    fun captureTemplate(frame: Frame) {
        val s = spec as? MaskSpec.Tracked ?: return
        trackTemplate = captureGradTemplate(frame, s.ref)
    }

    val hasTemplate: Boolean get() = trackTemplate != null

    fun rects(frame: Frame, tSec: Double): List<IntRect> {
        val fw = frame.width; val fh = frame.height
        return when (spec) {
            is MaskSpec.Fixed -> {
                val on = spec.ranges?.any { tSec >= it.first && tSec <= it.second } ?: true
                if (on) spec.rects.map { it.toPixels(fw, fh) } else emptyList()
            }
            is MaskSpec.Switching -> {
                val t = spec.template
                if (t != null) {
                    val scores = FloatArray(spec.candidates.size) { i ->
                        val pr = Detect.padRect(spec.candidates[i], t, Detect.SWITCH_PAD)
                        val tw = t.w + 2 * Detect.SWITCH_PAD; val th = t.h + 2 * Detect.SWITCH_PAD
                        Detect.matchTemplate(tile(frame, pr, tw, th), tw, th, t).score
                    }
                    lastScore = scores.maxOrNull() ?: -1f
                    switching!!.update(scores)
                }
                val act = switching!!.active()
                spec.candidates.filterIndexed { i, _ -> act[i] }.map { it.toPixels(fw, fh) }
            }
            is MaskSpec.Tracked -> {
                val tr = tracker!!
                val t = trackTemplate
                if (t == null) { trackState = "none"; return emptyList() }
                val win = tr.window(tSec, fw, fh)
                val (tw, th) = Detect.searchTileSize(win, spec.ref, t, fw, fh)
                val m = Detect.matchTemplate(tile(frame, win, tw, th), tw, th, t)
                lastScore = m.score
                tr.update(tSec, win, m, tw, th)
                trackState = tr.state
                listOfNotNull(tr.activeRect(tSec)?.toPixels(fw, fh))
            }
        }
    }

    val dilatePx: Int get() = spec.dilatePx
    val featherPx: Int get() = spec.featherPx
}
