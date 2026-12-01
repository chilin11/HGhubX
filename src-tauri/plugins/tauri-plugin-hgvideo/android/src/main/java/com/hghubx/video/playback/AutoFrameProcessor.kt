package com.hghubx.video.playback

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import com.hghubx.video.frame.RgbaFrame
import com.hghubx.video.infer.OrtBackend
import com.hghubx.video.mask.AutoDetector
import com.hghubx.video.pipeline.RoiInpainter
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean

/** WebView still owns demux, decode, audio, clock, HLS and controls. This optional worker accepts
 * one bounded, timestamped SDR sample and returns only transparent repair patches. No media URL. */
class AutoFrameProcessor(private val ctx: Context) {
    private val busy = AtomicBoolean(false)
    private var detector: AutoDetector? = null
    private var backend: OrtBackend? = null
    private var painter: RoiInpainter? = null
    private var stats = RoiInpainter.Stats()
    private var lastSeq = -1L
    private var lastTime = -1.0
    private var lastFrameAt = 0L
    private var slow = 0
    private var reason = "disabled"
    private val main = android.os.Handler(android.os.Looper.getMainLooper())
    private val sessions = AutoSessionGate(
        clock = SystemClock::elapsedRealtime,
        scheduler = object : AutoSessionGate.Scheduler {
            override fun post(task: Runnable) { main.post(task) }
            override fun postDelayed(task: Runnable, delayMs: Long) { main.postDelayed(task, delayMs) }
            override fun remove(task: Runnable) { main.removeCallbacks(task) }
        },
        enqueue = { VideoWork.executor.execute(it) },
        release = { release() },
    )
    private fun result(why: String, applied: Boolean = false) = JSONObject().put("reason", why)
        .put("backend", if (applied) "npu_qnn_htp" else "off").put("ready", why == "ready")
    private fun safe(e: Throwable): String = e.message?.takeIf { it in setOf("detector_model_missing", "detector_incompatible",
        "detector_hash_mismatch", "detector_provenance_missing", "detector_golden_mismatch", "detector_invalid_output",
        "model_missing", "model_incompatible", "model_hash_mismatch", "golden_mismatch", "soc_unsupported", "abi_not_arm64", "runtime_libs_missing") }
        ?: if (e is LinkageError) "runtime_load_failed" else "native_pipeline_failed"
    private fun safety(): String? {
        val power = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (Build.VERSION.SDK_INT >= 29 && power.currentThermalStatus >= PowerManager.THERMAL_STATUS_MODERATE) return "thermal"
        if (power.isPowerSaveMode) return "power_saver"
        val b=ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level=b?.getIntExtra(BatteryManager.EXTRA_LEVEL,-1) ?: -1
        val scale=b?.getIntExtra(BatteryManager.EXTRA_SCALE,100) ?: 100
        if (level>=0 && scale>0 && level*100/scale<15 && b?.getIntExtra(BatteryManager.EXTRA_PLUGGED,0)==0) return "battery_low"
        return null
    }
    fun prepare(token: String, rights: Boolean, reply: (JSONObject) -> Unit) {
        if (!rights || !token.matches(Regex("[a-zA-Z0-9_-]{1,80}"))) { reply(result("rights_required")); return }
        val accepted = sessions.prepare(token) prepareWork@{ session ->
            var prepared = false
            try {
                if (!sessions.owns(session)) { reply(result("cancelled")); return@prepareWork }
                reason="preparing"
                // Must not initialize QNN or consume video frames if the detection prerequisite is absent.
                check(AutoDetector.present(ctx)) { "detector_model_missing" }
                safety()?.let { reason=it; reply(result(it)); return@prepareWork }
                detector=AutoDetector.open(ctx)
                if (!sessions.owns(session)) { release(); reply(result("cancelled")); return@prepareWork }
                backend=PlaybackBackend.open(ctx)
                if (!sessions.owns(session)) { release(); reply(result("cancelled")); return@prepareWork }
                painter=RoiInpainter(backend!!).apply { reuseEnabled=false }
                stats=RoiInpainter.Stats(); lastSeq=-1; lastTime=-1.0; lastFrameAt=0; slow=0
                if (!sessions.ready(session)) { release(); reply(result("cancelled")); return@prepareWork }
                reason="ready"; prepared=true
                reply(result(reason))
            } catch (e: Exception) { prepared=false; reason=safe(e); release(); reply(result(reason)) }
              catch (e: LinkageError) { prepared=false; reason=safe(e); release(); reply(result(reason)) }
            finally {
                Log.i("HGVideo", result(reason).put("event","auto.prepare").toString())
                if (!prepared) sessions.abandon(session)
            }
        }
        if (!accepted) reply(result("busy"))
    }
    fun stop(token: String? = null) { sessions.stop(token) }
    private fun release() {
        try { detector?.close() } finally { detector=null; try { backend?.release() } finally { backend=null; painter=null } }
    }
    fun frame(token: String, seq: Long, time: Double, png: String, reply: (JSONObject) -> Unit) {
        val session=sessions.current(token) ?: run { reply(result("cancelled")); return }
        if (png.length>1_400_000 || !time.isFinite() || time<0 || seq<0) { reply(result("invalid_frame")); return }
        if (!busy.compareAndSet(false,true)) { reply(result("busy")); return }
        VideoWork.executor.execute {
            val start=System.nanoTime()
            try {
                if (!sessions.owns(session) || painter==null || detector==null) { reply(result("cancelled")); return@execute }
                safety()?.let { reason=it; release(); reply(result(it)); return@execute }
                val now=SystemClock.elapsedRealtime(); sessions.touch(session)
                if (seq<=lastSeq || time<=lastTime || now-lastFrameAt<75) { reply(result("frame_discontinuity")); return@execute }
                lastSeq=seq; lastTime=time; lastFrameAt=now
                val bytes=Base64.decode(png,Base64.NO_WRAP)
                val bounds=BitmapFactory.Options().apply { inJustDecodeBounds=true }
                BitmapFactory.decodeByteArray(bytes,0,bytes.size,bounds)
                require(bounds.outWidth in 2..640 && bounds.outHeight in 2..640 && bounds.outWidth*bounds.outHeight<=640*360) { "invalid_frame" }
                val bitmap=BitmapFactory.decodeByteArray(bytes,0,bytes.size) ?: error("invalid_frame")
                val w=bitmap.width; val h=bitmap.height
                val pixels=IntArray(w*h)
                try { bitmap.getPixels(pixels,0,w,0,0,w,h) } finally { bitmap.recycle() }
                val frame=RgbaFrame(w,h)
                for (i in pixels.indices) { val p=pixels[i]; val k=i*4; frame.data[k]=(p shr 16).toByte(); frame.data[k+1]=(p shr 8).toByte(); frame.data[k+2]=p.toByte(); frame.data[k+3]=-1 }
                val rects=detector!!.detect(frame,time)
                if (!sessions.owns(session)) { reply(result("cancelled")); return@execute }
                if (rects.isEmpty()) { reply(result("no_confirmed_watermark").put("seq",seq)); return@execute }
                painter!!.process(frame,rects,2,3,stats)
                if (!sessions.owns(session)) { reply(result("cancelled")); return@execute }
                // Transparent everywhere except the exact dilated/feathered current mask.
                java.util.Arrays.fill(pixels,0)
                for (r in rects.map { it.inflate(5,w,h) }) for (y in r.y until r.bottom) for (x in r.x until r.right) {
                    val i=y*w+x; val k=i*4
                    pixels[i]=(0xff shl 24) or ((frame.data[k].toInt() and 255) shl 16) or ((frame.data[k+1].toInt() and 255) shl 8) or (frame.data[k+2].toInt() and 255)
                }
                val output=Bitmap.createBitmap(pixels,w,h,Bitmap.Config.ARGB_8888)
                val stream=ByteArrayOutputStream()
                try { check(output.compress(Bitmap.CompressFormat.PNG,100,stream)) } finally { output.recycle() }
                val elapsed=(System.nanoTime()-start)/1e6
                if (elapsed>65) slow++ else slow=maxOf(0,slow-1)
                if (slow>=4) { reason="frame_budget_exceeded"; release(); reply(result(reason)); return@execute }
                val masks=JSONArray()
                for (r in rects) masks.put(JSONObject().put("x",r.x.toDouble()/w).put("y",r.y.toDouble()/h).put("w",r.w.toDouble()/w).put("h",r.h.toDouble()/h))
                reply(result("patch_ready",true).put("seq",seq).put("time",time).put("width",w).put("height",h)
                    .put("png",Base64.encodeToString(stream.toByteArray(),Base64.NO_WRAP)).put("rects",masks)
                    .put("detectMs",detector!!.inferMs).put("inferP95Ms",stats.pct(.95)).put("nativeMs",elapsed))
            } catch (e: Exception) { reason=safe(e); release(); reply(result(reason)) }
              catch (e: LinkageError) { reason=safe(e); release(); reply(result(reason)) }
            finally { busy.set(false) }
        }
    }
}
