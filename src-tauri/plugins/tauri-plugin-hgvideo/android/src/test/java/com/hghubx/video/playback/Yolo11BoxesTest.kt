package com.hghubx.video.playback

import com.hghubx.video.frame.IntRect
import com.hghubx.video.frame.RgbaFrame
import com.hghubx.video.mask.Yolo11Boxes
import org.junit.Assert.*
import org.junit.Test
import java.nio.FloatBuffer

class Yolo11BoxesTest {
    private fun raw(score: Float = .3f): FloatArray = FloatArray(5*2100).also {
        it[0]=160f; it[2100]=160f; it[4200]=40f; it[6300]=20f; it[8400]=score
    }
    @Test fun channelMajorPixelXywhIsUnletterboxed() {
        assertEquals(IntRect(280,160,80,40),Yolo11Boxes.candidates(raw(),640,360,.25f).single().second)
        assertTrue(Yolo11Boxes.candidates(raw(),640,360,.9f).isEmpty())
    }
    @Test fun paddingAndRgbOrderAreExact() {
        val f=RgbaFrame(4,2)
        for(y in 0..1) for(x in 0..3) f.setRgb(x,y,255,128,0)
        val b=FloatBuffer.allocate(3*320*320); Yolo11Boxes.input(f,b)
        assertEquals(114f/255f,b.get(0),1e-6f)
        assertEquals(1f,b.get(160*320+160),1e-6f)
        assertEquals(128f/255f,b.get(320*320+160*320+160),1e-6f)
        assertEquals(0f,b.get(2*320*320+160*320+160),1e-6f)
    }
    @Test fun nonfiniteAndInvalidScoresAreRejected() {
        assertTrue(Yolo11Boxes.candidates(raw(Float.NaN),640,360,.25f).isEmpty())
        assertTrue(Yolo11Boxes.candidates(raw(1.1f),640,360,.25f).isEmpty())
        val r=raw();r[0]=Float.POSITIVE_INFINITY
        assertTrue(Yolo11Boxes.candidates(r,640,360,.25f).isEmpty())
    }
    @Test fun nmsKeepsHighestAndDoesNotEraseLargeRegions() {
        val r=IntRect(50,50,40,20)
        assertEquals(listOf(r),Yolo11Boxes.select(listOf(.7f to r,.5f to IntRect(51,51,40,20)),640,360))
        val raw=raw();raw[4200]=300f;raw[6300]=170f
        assertTrue(Yolo11Boxes.candidates(raw,640,360,.25f).isEmpty())
    }
    @Test fun portraitGeometryUsesIndependentScaleAndClipsPadding() {
        val g=Yolo11Boxes.geometry(360,640)
        assertEquals(70,g.px);assertEquals(0,g.py)
        val r=raw();r[0]=75f;r[4200]=20f
        val box=Yolo11Boxes.candidates(r,360,640,.25f).single().second
        assertEquals(0,box.x);assertEquals(30,box.right)
    }
}
