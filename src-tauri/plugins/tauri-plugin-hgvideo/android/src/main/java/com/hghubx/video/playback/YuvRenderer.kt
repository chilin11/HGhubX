package com.hghubx.video.playback

import android.graphics.RectF
import android.opengl.EGL14
import android.opengl.GLES20 as G
import android.view.Surface
import com.hghubx.video.frame.I420Frame
import com.hghubx.video.frame.NormRect
import java.io.Closeable
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Geometry is shared by the GL display and touch editor; masks always use decoded coordinates. */
class VideoGeometry(val fw: Int, val fh: Int, val rotation: Int, val vw: Int, val vh: Int) {
    val turn = ((rotation / 90) % 4 + 4) % 4
    private val dw = if (turn % 2 == 0) fw else fh
    private val dh = if (turn % 2 == 0) fh else fw
    private val scale = minOf(vw.toFloat() / dw, vh.toFloat() / dh)
    val box = RectF((vw - dw * scale) / 2, (vh - dh * scale) / 2, (vw + dw * scale) / 2, (vh + dh * scale) / 2)
    fun point(x: Float, y: Float): Pair<Double, Double> {
        val sx = ((x - box.left) / box.width()).toDouble().coerceIn(0.0, 1.0)
        val sy = ((y - box.top) / box.height()).toDouble().coerceIn(0.0, 1.0)
        return when (turn) { 1 -> sy to 1 - sx; 2 -> 1 - sx to 1 - sy; 3 -> 1 - sy to sx; else -> sx to sy }
    }
    fun screen(r: NormRect): RectF {
        fun p(x: Double, y: Double): Pair<Float, Float> {
            val s = when (turn) { 1 -> 1 - y to x; 2 -> 1 - x to 1 - y; 3 -> y to 1 - x; else -> x to y }
            return (box.left + s.first.toFloat() * box.width()) to (box.top + s.second.toFloat() * box.height())
        }
        val a = p(r.x, r.y); val b = p(r.x + r.w, r.y + r.h)
        return RectF(minOf(a.first, b.first), minOf(a.second, b.second), maxOf(a.first, b.first), maxOf(a.second, b.second))
    }
}

/** One worker owns EGL, decoder, HTP session and frames. No frame serialization through IPC. */
class YuvRenderer(surface: Surface, private val frame: I420Frame) : Closeable {
    private val display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
    private var context = EGL14.EGL_NO_CONTEXT
    private var window = EGL14.EGL_NO_SURFACE
    private var program = 0
    private val textures = IntArray(3)
    private val buffers = listOf(frame.y, frame.u, frame.v).map { ByteBuffer.allocateDirect(it.size) }
    private val vertices = ByteBuffer.allocateDirect(8 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().apply {
        put(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f)); flip()
    }
    init {
        try {
            check(EGL14.eglInitialize(display, IntArray(2), 0, IntArray(2), 0)) { "egl_initialize" }
            val configs = arrayOfNulls<android.opengl.EGLConfig>(1)
            val count = IntArray(1)
            check(EGL14.eglChooseConfig(display, intArrayOf(EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT, EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8,
                EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_NONE), 0, configs, 0, 1, count, 0) && count[0] > 0) { "egl_config" }
            context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0)
            window = EGL14.eglCreateWindowSurface(display, configs[0], surface, intArrayOf(EGL14.EGL_NONE), 0)
            check(EGL14.eglMakeCurrent(display, window, window, context)) { "egl_current" }
            fun shader(type: Int, source: String): Int {
                val s = G.glCreateShader(type)
                G.glShaderSource(s, source); G.glCompileShader(s)
                val ok = IntArray(1); G.glGetShaderiv(s, G.GL_COMPILE_STATUS, ok, 0)
                if (ok[0] == 0) { G.glDeleteShader(s); error("gl_shader") }; return s
            }
            val vs = shader(G.GL_VERTEX_SHADER, "attribute vec2 p; varying vec2 t; void main(){gl_Position=vec4(p,0.,1.); t=vec2((p.x+1.)*.5,(1.-p.y)*.5);}")
            val fs = shader(G.GL_FRAGMENT_SHADER, """
                precision mediump float; varying vec2 t; uniform sampler2D yTex,uTex,vTex;
                uniform int turn; uniform vec4 coeff; uniform vec2 yMap;
                void main(){vec2 q=t; if(turn==1)q=vec2(t.y,1.-t.x); else if(turn==2)q=1.-t; else if(turn==3)q=vec2(1.-t.y,t.x);
                float y=(texture2D(yTex,q).r-yMap.x)*yMap.y;
                float u=texture2D(uTex,q).r-128./255.; float v=texture2D(vTex,q).r-128./255.;
                gl_FragColor=vec4(y+coeff.x*v,y+coeff.y*u+coeff.z*v,y+coeff.w*u,1.);}
            """.trimIndent())
            program = G.glCreateProgram(); G.glAttachShader(program, vs); G.glAttachShader(program, fs); G.glLinkProgram(program)
            G.glDeleteShader(vs); G.glDeleteShader(fs)
            val ok = IntArray(1); G.glGetProgramiv(program, G.GL_LINK_STATUS, ok, 0); check(ok[0] != 0) { "gl_link" }
            G.glUseProgram(program); G.glGenTextures(3, textures, 0)
            G.glPixelStorei(G.GL_UNPACK_ALIGNMENT, 1)
            for (i in 0..2) {
                G.glActiveTexture(G.GL_TEXTURE0 + i); G.glBindTexture(G.GL_TEXTURE_2D, textures[i])
                G.glTexParameteri(G.GL_TEXTURE_2D, G.GL_TEXTURE_MIN_FILTER, G.GL_LINEAR)
                G.glTexParameteri(G.GL_TEXTURE_2D, G.GL_TEXTURE_MAG_FILTER, G.GL_LINEAR)
                G.glTexParameteri(G.GL_TEXTURE_2D, G.GL_TEXTURE_WRAP_S, G.GL_CLAMP_TO_EDGE)
                G.glTexParameteri(G.GL_TEXTURE_2D, G.GL_TEXTURE_WRAP_T, G.GL_CLAMP_TO_EDGE)
                G.glTexImage2D(G.GL_TEXTURE_2D, 0, G.GL_LUMINANCE, if(i==0) frame.width else frame.cw,
                    if(i==0) frame.height else frame.ch, 0, G.GL_LUMINANCE, G.GL_UNSIGNED_BYTE, null)
                G.glUniform1i(G.glGetUniformLocation(program, listOf("yTex", "uTex", "vTex")[i]), i)
            }
            G.glUniform4f(G.glGetUniformLocation(program, "coeff"), frame.rv, frame.gu, frame.gv, frame.bu)
            G.glUniform2f(G.glGetUniformLocation(program, "yMap"), frame.yOffset / 255f, frame.yScale)
            val loc = G.glGetAttribLocation(program, "p"); G.glEnableVertexAttribArray(loc)
            G.glVertexAttribPointer(loc, 2, G.GL_FLOAT, false, 0, vertices)
        } catch (e: Throwable) { close(); throw e }
    }
    fun draw(geometry: VideoGeometry) {
        G.glViewport(0, 0, geometry.vw, geometry.vh); G.glClearColor(0f, 0f, 0f, 1f); G.glClear(G.GL_COLOR_BUFFER_BIT)
        val r = geometry.box
        G.glViewport(r.left.toInt(), (geometry.vh - r.bottom).toInt(), r.width().toInt(), r.height().toInt())
        G.glUniform1i(G.glGetUniformLocation(program, "turn"), geometry.turn)
        val arrays = listOf(frame.y, frame.u, frame.v)
        for (i in 0..2) {
            val b = buffers[i]; b.clear(); b.put(arrays[i]); b.flip()
            G.glActiveTexture(G.GL_TEXTURE0 + i); G.glBindTexture(G.GL_TEXTURE_2D, textures[i])
            G.glTexSubImage2D(G.GL_TEXTURE_2D, 0, 0, 0, if(i==0) frame.width else frame.cw,
                if(i==0) frame.height else frame.ch, G.GL_LUMINANCE, G.GL_UNSIGNED_BYTE, b)
        }
        G.glDrawArrays(G.GL_TRIANGLE_STRIP, 0, 4)
        check(G.glGetError() == G.GL_NO_ERROR && EGL14.eglSwapBuffers(display, window)) { "gl_present_failed" }
    }
    override fun close() {
        if (program != 0) G.glDeleteProgram(program)
        G.glDeleteTextures(3, textures, 0)
        EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
        if (window != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display, window)
        if (context != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(display, context)
        EGL14.eglTerminate(display)
    }
}
