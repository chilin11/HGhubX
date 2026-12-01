package com.hghubx.video.mask

import com.hghubx.video.frame.Frame
import com.hghubx.video.frame.IntRect
import java.nio.FloatBuffer
import kotlin.math.ceil
import kotlin.math.floor

/** CPU preprocessing/box decoding/NMS, NOT CPU model inference. YOLO11 single-class raw [1,5,2100]. */
object Yolo11Boxes {
    const val SIZE = 320
    const val ANCHORS = 2100
    data class Geometry(val w: Int, val h: Int, val px: Int, val py: Int)
    fun geometry(width: Int, height: Int): Geometry {
        val scale=SIZE.toDouble()/maxOf(width,height)
        val w=(width*scale+.5).toInt(); val h=(height*scale+.5).toInt()
        return Geometry(w,h,(SIZE-w)/2,(SIZE-h)/2)
    }
    fun input(frame: Frame, dst: FloatBuffer) {
        val g=geometry(frame.width,frame.height); val plane=SIZE*SIZE
        val data=FloatArray(3*plane) { 114f/255f }
        for (j in 0 until g.h) {
            val fy=((j+.5f)*frame.height/g.h-.5f).coerceIn(0f,(frame.height-1).toFloat())
            val y0=fy.toInt(); val y1=minOf(y0+1,frame.height-1); val wy=fy-y0
            for (i in 0 until g.w) {
                val fx=((i+.5f)*frame.width/g.w-.5f).coerceIn(0f,(frame.width-1).toFloat())
                val x0=fx.toInt(); val x1=minOf(x0+1,frame.width-1); val wx=fx-x0
                val a=frame.rgb(x0,y0); val b=frame.rgb(x1,y0); val c=frame.rgb(x0,y1); val d=frame.rgb(x1,y1)
                val p=(j+g.py)*SIZE+i+g.px
                for (channel in 0..2) {
                    val shift=16-channel*8
                    data[channel*plane+p]=(((a shr shift) and 255)*(1-wx)*(1-wy)+((b shr shift) and 255)*wx*(1-wy)+
                        ((c shr shift) and 255)*(1-wx)*wy+((d shr shift) and 255)*wx*wy)/255f
                }
            }
        }
        dst.clear(); dst.put(data); dst.flip()
    }
    fun candidates(raw: FloatArray, width: Int, height: Int, confidence: Float): List<Pair<Float,IntRect>> {
        require(raw.size==5*ANCHORS)
        val g=geometry(width,height); val sx=g.w.toDouble()/width; val sy=g.h.toDouble()/height
        val out=ArrayList<Pair<Float,IntRect>>()
        for (i in 0 until ANCHORS) {
            val score=raw[4*ANCHORS+i]
            val cx=raw[i]; val cy=raw[ANCHORS+i]; val w=raw[2*ANCHORS+i]; val h=raw[3*ANCHORS+i]
            if (!score.isFinite() || !cx.isFinite() || !cy.isFinite() || !w.isFinite() || !h.isFinite() || score<confidence || score>1 || w<=0 || h<=0) continue
            val x0=floor(((cx-w/2-g.px)/sx).coerceIn(0.0,width.toDouble())).toInt()
            val y0=floor(((cy-h/2-g.py)/sy).coerceIn(0.0,height.toDouble())).toInt()
            val x1=ceil(((cx+w/2-g.px)/sx).coerceIn(0.0,width.toDouble())).toInt()
            val y1=ceil(((cy+h/2-g.py)/sy).coerceIn(0.0,height.toDouble())).toInt()
            if (x1-x0>=3 && y1-y0>=3 && (x1-x0).toDouble()*(y1-y0)<=width*height*.12)
                out += score to IntRect(x0,y0,x1-x0,y1-y0)
        }
        return out
    }
    fun select(candidates: List<Pair<Float,IntRect>>, width: Int, height: Int): List<IntRect> {
        val current=ArrayList<IntRect>()
        for ((_,r) in candidates.sortedByDescending { it.first }) {
            if (current.none { it.iou(r)>.35 }) current+=r
            if (current.size==4) break
        }
        return if (current.sumOf { it.w.toDouble()*it.h }<=width*height*.16) current else emptyList()
    }
}
