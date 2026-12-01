package com.hghubx.video.playback

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import com.hghubx.video.frame.I420Frame
import com.hghubx.video.frame.NormRect
import com.hghubx.video.infer.OrtBackend
import com.hghubx.video.mask.*
import com.hghubx.video.pipeline.RoiInpainter
import com.hghubx.video.video.Mp4VideoReader
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

/** No audio decoder, AudioTrack, MediaPlayer, muxer or output file exists in this display path. */
class OwnedPlaybackSession(
    private val ctx: Context, private val uri: Uri, private val surface: Surface,
    private val report: (Snapshot) -> Unit,
) {
    data class Control(val paused: Boolean = true, val enabled: Boolean = false, val spec: MaskSpec? = null)
    data class Snapshot(val ptsUs: Long, val durationUs: Long, val geometry: VideoGeometry?,
        val backend: String, val reason: String, val frames: Int, val skipped: Int,
        val inferences: Int, val inferP95Ms: Double, val frameP95Ms: Double,
        val track: String, val active: List<NormRect>, val ended: Boolean = false)
    @Volatile var control = Control()
    @Volatile var seekUs = -1L
    @Volatile var viewWidth = 1
    @Volatile var viewHeight = 1
    private val cancelled = AtomicBoolean(false)
    private val signal = Object()
    fun wake() { synchronized(signal) { signal.notifyAll() } }
    fun stop() { cancelled.set(true); wake() }
    private fun waitFor(ms: Long) { synchronized(signal) { if (!cancelled.get()) signal.wait(ms.coerceAtLeast(1)) } }
    fun start() { VideoWork.executor.execute { if (!cancelled.get()) run() } }

    private fun run() {
        var backend: OrtBackend? = null
        var renderer: YuvRenderer? = null
        var reason = "disabled"
        var shown = 0; var skipped = 0
        var pts = 0L; var duration = 0L
        var geometry: VideoGeometry? = null
        var stats = RoiInpainter.Stats()
        val timings = ArrayList<Double>()
        fun p95() = if (timings.isEmpty()) -1.0 else timings.sorted()[(timings.size * .95).toInt().coerceAtMost(timings.size - 1)]
        var active = emptyList<NormRect>()
        var track = "none"
        var applied = false
        var lastReport = 0L
        fun emit(ended: Boolean = false, force: Boolean = false) {
            val now = SystemClock.elapsedRealtime()
            if (!force && now - lastReport < 500) return
            lastReport = now
            val s = Snapshot(pts, duration, geometry, if(applied) "npu_qnn_htp" else "off", reason,
                shown, skipped, stats.inferences, stats.pct(.95), p95(), track, active, ended)
            report(s)
            // No URI, filename or raw frame is logged. Counters are per session, not power evidence.
            Log.i("HGVideo", JSONObject().put("event", "owned.playback").put("backend", s.backend)
                .put("reason", s.reason).put("frames", shown).put("skipped", skipped).put("inferences", stats.inferences)
                .put("inferP95Ms", s.inferP95Ms).put("frameP95Ms", s.frameP95Ms).put("ptsUs", pts).put("track", track).toString())
        }
        try {
            require(uri.scheme == "content") { "source_not_owned" }
            ctx.contentResolver.openFileDescriptor(uri, "r").use { fd ->
                require(fd != null && fd.statSize > 0) { "local_seekable_file_required" }
                Mp4VideoReader(fd.fileDescriptor).use { reader ->
                    val vi = reader.info
                    require(vi.width in 2..1280 && vi.height in 2..1280 && vi.width.toLong() * vi.height <= 1280L * 720 && !vi.hdr) { "only_sdr_up_to_720p" }
                    require(vi.rotation % 90 == 0) { "unsupported_rotation" }
                    duration = vi.durationUs
                    val source = I420Frame(vi.width, vi.height, vi.bt709, vi.fullRange)
                    val frame = I420Frame(vi.width, vi.height, vi.bt709, vi.fullRange)
                    renderer = YuvRenderer(surface, frame)
                    var painter: RoiInpainter? = null
                    var provider: MaskProvider? = null
                    var lastSpec: MaskSpec? = null
                    var prepared: MaskSpec? = null
                    var haveFrame = false
                    var dirty = true
                    var previous: Control? = null
                    var failed = false
                    var inhibit = false
                    var slow = 0
                    var eos = false
                    var reportedEnd = false
                    var anchor = 0L
                    var lastSafety = 0L
                    var safety: String? = null
                    while (!cancelled.get()) {
                        val c = control
                        if (previous?.enabled == true && !c.enabled) { failed = false; inhibit = false; reason = "disabled"; applied = false }
                        if (c != previous) { dirty = true; anchor = 0; previous = c }
                        if (geometry?.vw != viewWidth || geometry?.vh != viewHeight) dirty = true
                        val seek = seekUs
                        if (seek >= 0) {
                            seekUs = -1; reader.seekTo(seek); haveFrame = false; eos = false; reportedEnd = false; dirty = true; anchor = 0
                            painter?.reset(); provider = prepared?.let(::MaskProvider)
                            // Decode from previous keyframe; do not present pre-seek frames.
                            haveFrame = false
                            do {
                                val nextPts = reader.next(source) { cancelled.get() }
                                if (nextPts < 0) break
                                pts = nextPts; haveFrame = true
                            } while (pts < seek && !cancelled.get())
                            eos = !haveFrame
                        }
                        if ((!haveFrame && !eos) || (!c.paused && !dirty && !eos)) {
                            val nextPts = reader.next(source) { cancelled.get() }
                            haveFrame = nextPts >= 0; eos = !haveFrame
                            // Keep the last displayed timestamp on EOS instead of reporting -1 / resetting the slider.
                            if (haveFrame) pts = nextPts
                        }
                        if (cancelled.get()) break
                        if (eos) {
                            if (!reportedEnd) { applied = false; reason = "ended"; emit(ended = true, force = true); reportedEnd = true }
                            // EOS holds the final image but no active HTP session.
                            painter = null; backend?.release(); backend = null
                            waitFor(200); continue
                        }
                        if (c.paused && !dirty && haveFrame) { waitFor(100); continue }
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastSafety > 1000) { safety = safetyReason(); lastSafety = now }
                        if (safety != null && c.enabled) { inhibit = true; reason = safety!! }
                        if (c.spec !== lastSpec) {
                            lastSpec = c.spec
                            prepared = when (val spec = c.spec) {
                                is MaskSpec.Tracked -> MaskSpec.Tracked(spec.ref, pts / 1e6,
                                    captureGradTemplate(source, spec.ref), spec.searchPx, spec.dilatePx, spec.featherPx)
                                is MaskSpec.Switching -> MaskSpec.Switching(spec.candidates, spec.dilatePx, spec.featherPx,
                                    spec.holdFrames, captureGradTemplate(source, spec.candidates.first()))
                                else -> spec
                            }
                            provider = prepared?.let(::MaskProvider); painter?.reset(); slow = 0
                        }
                        if (c.enabled && !failed && !inhibit && backend == null && provider != null) {
                            reason = "preparing_htp"; applied = false; emit(force = true)
                            try {
                                backend = PlaybackBackend.open(ctx)
                                painter = RoiInpainter(backend!!).also { it.reuseEnabled = true }
                                if (cancelled.get()) break
                                anchor = 0
                            } catch (e: Exception) {
                                failed = true; reason = safeFailure(e); applied = false; emit(force = true)
                            } catch (_: LinkageError) {
                                // Library presence is not proof of loadability (ABI/linker/vendor dependencies).
                                failed = true; reason = "runtime_load_failed"; applied = false; emit(force = true)
                            }
                        }
                        if (control != c || cancelled.get()) { dirty = true; continue }
                        val start = System.nanoTime()
                        source.y.copyInto(frame.y); source.u.copyInto(frame.u); source.v.copyInto(frame.v)
                        applied = false; active = emptyList(); track = "none"
                        if (c.enabled && !failed && !inhibit && provider != null && painter != null) {
                            val rects = provider!!.rects(source, pts / 1e6)
                            track = provider!!.trackState
                            active = rects.map { NormRect(it.x.toDouble()/vi.width, it.y.toDouble()/vi.height, it.w.toDouble()/vi.width, it.h.toDouble()/vi.height) }
                            try {
                                val saver = (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).isPowerSaveMode
                                backend?.setPerfMode(if (saver) "power_saver" else "balanced")
                                painter!!.process(frame, rects, provider!!.dilatePx, provider!!.featherPx, stats)
                                applied = rects.isNotEmpty()
                                reason = if (applied) { if (saver) "ok_power_saver_hint" else "ok" }
                                    else if(track == "lost") "tracking_lost" else "no_active_mask"
                            } catch (_: Exception) {
                                failed = true; reason = "inference_failed"; active = emptyList()
                                // Roll back partially written patches; an error always shows untouched original.
                                source.y.copyInto(frame.y); source.u.copyInto(frame.u); source.v.copyInto(frame.v)
                            }
                        } else if (!c.enabled) reason = "disabled"
                        else if (c.spec == null) reason = "mask_missing"
                        val processingNs = System.nanoTime() - start
                        if (!c.paused) {
                            if (anchor == 0L) anchor = System.nanoTime() - pts * 1000
                            var due = anchor + pts * 1000 - System.nanoTime()
                            // A bounded, single-frame pipeline. Late frames are dropped, never queued/played in slow motion.
                            val budget = 1_000_000_000L / vi.frameRate
                            if (due < -budget * 2) {
                                skipped++; slow++; dirty = false
                                if (slow >= 8 && c.enabled) { inhibit = true; reason = "frame_budget_exceeded" }
                                applied = false
                                if (failed || inhibit) { painter = null; backend?.release(); backend = null }
                                emit(); continue
                            }
                            while (due > 0 && !cancelled.get() && control == c && seekUs < 0) {
                                waitFor((due / 1_000_000).coerceIn(1, 20)); due = anchor + pts * 1000 - System.nanoTime()
                            }
                            if (control != c || seekUs >= 0 || cancelled.get()) { dirty = true; continue }
                        }
                        if (control != c || cancelled.get()) { dirty = true; continue }
                        geometry = VideoGeometry(vi.width, vi.height, vi.rotation, viewWidth.coerceAtLeast(1), viewHeight.coerceAtLeast(1))
                        val drawStart = System.nanoTime()
                        renderer!!.draw(geometry!!)
                        shown++; dirty = false
                        val ms = (processingNs + System.nanoTime() - drawStart) / 1e6
                        // Exclude intentional pacing waits from the processing budget.
                        if (timings.size >= 240) timings.removeAt(0)
                        timings += ms
                        if (c.enabled && !c.paused && ms > 1000.0 / vi.frameRate * 1.25) slow++ else slow = maxOf(0, slow - 1)
                        if (slow >= 8 && c.enabled) { inhibit = true; reason = "frame_budget_exceeded" }
                        if ((failed || inhibit || !c.enabled) && backend != null) {
                            painter = null; backend?.release(); backend = null
                        }
                        emit(force = c.paused)
                    }
                }
            }
        } catch (e: Exception) {
            applied = false; reason = safeFailure(e); emit(ended = true, force = true)
        } finally {
            // An EGL teardown failure must never prevent release of the HTP session.
            try { renderer?.close() } finally { backend?.release() }
        }
    }

    private fun safetyReason(): String? {
        val power = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (Build.VERSION.SDK_INT >= 29 && power.currentThermalStatus >= PowerManager.THERMAL_STATUS_SEVERE) return "thermal_severe"
        val b = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = b?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = b?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val plugged = b?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        if (level >= 0 && scale > 0 && level * 100 / scale < 15 && plugged == 0) return "battery_low"
        return null
    }
    private fun safeFailure(e: Exception): String {
        val known = setOf("abi_not_arm64", "soc_unsupported", "runtime_libs_missing", "model_missing", "model_incompatible",
            "model_hash_mismatch", "golden_mismatch", "local_seekable_file_required", "only_sdr_up_to_720p", "unsupported_rotation", "source_not_owned")
        return e.message?.takeIf { it in known } ?: "native_pipeline_failed"
    }
}
