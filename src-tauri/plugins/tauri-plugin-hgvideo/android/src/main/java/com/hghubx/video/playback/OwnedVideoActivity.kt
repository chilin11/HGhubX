package com.hghubx.video.playback

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.net.Uri
import android.os.Bundle
import android.view.*
import android.widget.*
import com.hghubx.video.frame.NormRect
import com.hghubx.video.mask.MaskSpec

/** Isolated local-only display, not an overlay on the upstream WebView player. Never outputs sound. */
class OwnedVideoActivity : Activity(), SurfaceHolder.Callback {
    private lateinit var surface: SurfaceView
    private lateinit var overlay: Editor
    private lateinit var status: TextView
    private lateinit var pause: Button
    private lateinit var effect: CheckBox
    private lateinit var seek: SeekBar
    private var source: Uri? = null
    private var session: OwnedPlaybackSession? = null
    private var selected = emptyList<NormRect>()
    private var mode = 0
    private var acknowledged = false
    private var resumed = false
    private var ready = false
    private var paused = true
    private var editing = false
    private var latest: OwnedPlaybackSession.Snapshot? = null
    private var seeking = false
    private var pendingSeek = -1L

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.rgb(20,20,20)); setPadding(8,8,8,8) }
        setContentView(root)
        root.setOnApplyWindowInsetsListener { view, insets ->
            view.setPadding(8 + insets.systemWindowInsetLeft, 8 + insets.systemWindowInsetTop,
                8 + insets.systemWindowInsetRight, 8 + insets.systemWindowInsetBottom)
            insets
        }
        root.requestApplyInsets()
        fun row() = LinearLayout(this).also { root.addView(it, LinearLayout.LayoutParams(-1,-2)) }
        fun button(row: LinearLayout, text: String, action: () -> Unit) = Button(this).apply {
            this.text = text; textSize = 12f; setOnClickListener { action() }; row.addView(this, LinearLayout.LayoutParams(0,-2,1f))
        }
        val top = row()
        button(top, "返回") { finish() }
        button(top, "选择本地视频") { choose() }
        root.addView(TextView(this).apply {
            text = "HTP 实验播放 · 全程无声 · 仅自有/授权素材\n不保存或导出；仅 SDR ≤720p。未承诺稳定实时、画质或节能。"; textSize=12f; setTextColor(Color.LTGRAY)
        })
        val area = FrameLayout(this)
        root.addView(area, LinearLayout.LayoutParams(-1,0,1f))
        surface = SurfaceView(this); surface.holder.addCallback(this)
        area.addView(surface, FrameLayout.LayoutParams(-1,-1))
        overlay = Editor(); area.addView(overlay, FrameLayout.LayoutParams(-1,-1))
        val controls = row()
        pause = button(controls, "播放") {
            if (source == null) return@button
            paused = !paused
            if (!paused) {
                editing = false
                // EOS retains the last frame. A new play request must explicitly rewind the decoder.
                if (latest?.ended == true) session?.seekUs = 0
            }
            updateControl()
        }
        button(controls, "暂停框选") {
            paused = true; effect.isChecked = false; editing = true
            updateControl(); status.text = "拖动框选水印（最多 8 处）；移动模式只保留一处。轮换模式首框必须含当前水印，作为模板。"
        }
        button(controls, "清空遮罩") {
            selected = emptyList(); effect.isChecked = false; updateControl(specChanged = true)
        }
        val modes = row()
        val spinner = Spinner(this)
        spinner.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, listOf("固定", "位置轮换", "跟踪移动"))
        modes.addView(spinner, LinearLayout.LayoutParams(0,-2,1f))
        spinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onNothingSelected(parent: AdapterView<*>?) {}
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                mode = position; if (mode == 2) selected = selected.take(1)
                effect.isChecked = false; paused = true; updateControl(specChanged = true)
            }
        }
        effect = CheckBox(this).apply { text = "启用 HTP"; textSize = 12f }
        modes.addView(effect, LinearLayout.LayoutParams(0,-2,1f))
        effect.setOnCheckedChangeListener { _, checked ->
            if (checked && (source == null || selected.isEmpty())) {
                effect.isChecked = false; status.text = "请先选择素材并暂停框选。"
            } else if (checked && !acknowledged) {
                effect.isChecked = false
                AlertDialog.Builder(this).setTitle("确认素材权利").setMessage("我拥有或已获授权处理所选素材，不用于去除他人作品或站点的水印。处理只显示、不导出。")
                    .setNegativeButton("取消", null).setPositiveButton("我有权处理") { _, _ ->
                        acknowledged = true; effect.isChecked = true
                    }.show()
            } else { editing = false; updateControl() }
        }
        seek = SeekBar(this).apply { max = 1000 }
        root.addView(seek)
        seek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onStartTrackingTouch(s: SeekBar) { seeking = true }
            override fun onProgressChanged(s: SeekBar, progress: Int, fromUser: Boolean) {}
            override fun onStopTrackingTouch(s: SeekBar) {
                seeking = false
                latest?.let { session?.seekUs = it.durationUs * s.progress / 1000; session?.wake() }
            }
        })
        status = TextView(this).apply { text="请选择本地视频。在线/上游地址不接受，音轨永不解码。"; textSize=11f; setTextColor(Color.LTGRAY); minLines=9; maxLines=9 }
        root.addView(status, LinearLayout.LayoutParams(-1,-2))
        // URI grants/rights deliberately do not survive Activity recreation; choose again safely.
    }

    private fun choose() {
        paused = true; updateControl()
        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE); type = "video/*"; putExtra(Intent.EXTRA_LOCAL_ONLY, true)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }, 41)
    }
    @Deprecated("Platform document picker callback")
    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        super.onActivityResult(request, result, data)
        if (request != 41 || result != RESULT_OK) return
        val uri = data?.data ?: return
        if (uri.scheme != "content") { status.text = "只允许系统选择器提供的本地 content 文件。"; return }
        stopSession()
        source = uri; selected = emptyList(); latest = null; acknowledged = false
        effect.isChecked = false; paused = true; editing = false; pendingSeek = -1
        overlay.geometry = null; overlay.invalidate()
        maybeStart()
    }
    override fun onResume() { super.onResume(); resumed = true; maybeStart() }
    override fun onPause() {
        resumed = false; paused = true; pendingSeek = latest?.ptsUs?.coerceAtLeast(0) ?: -1
        effect.isChecked = false; stopSession(); super.onPause()
    }
    override fun onDestroy() { stopSession(); super.onDestroy() }
    override fun surfaceCreated(holder: SurfaceHolder) { ready = true; maybeStart() }
    override fun surfaceDestroyed(holder: SurfaceHolder) {
        ready = false
        if (session != null) pendingSeek = latest?.ptsUs?.coerceAtLeast(0) ?: -1
        paused = true; effect.isChecked = false; updateControl(); stopSession()
    }
    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        session?.let { it.viewWidth = width; it.viewHeight = height; it.wake() }
        overlay.geometry?.let { overlay.geometry = VideoGeometry(it.fw, it.fh, it.rotation, width, height); overlay.invalidate() }
    }
    private fun stopSession() { session?.stop(); session = null; pause.text = "播放" }
    private fun maybeStart() {
        val uri = source ?: return
        if (!resumed || !ready || session != null) return
        lateinit var next: OwnedPlaybackSession
        next = OwnedPlaybackSession(applicationContext, uri, surface.holder.surface) { s ->
            runOnUiThread { if (!isFinishing && session === next) show(s) }
        }
        session = next; next.viewWidth = surface.width; next.viewHeight = surface.height
        if (pendingSeek >= 0) { next.seekUs = pendingSeek; pendingSeek = -1 }
        updateControl(specChanged = true); next.start()
    }
    private fun spec(): MaskSpec? {
        if (selected.isEmpty()) return null
        return when(mode) {
            1 -> MaskSpec.Switching(selected, 2, 3, 3, null)
            2 -> MaskSpec.Tracked(selected.first(), (latest?.ptsUs ?: 0) / 1e6, null, 64, 2, 3)
            else -> MaskSpec.Fixed(selected, 2, 3, null)
        }
    }
    private fun updateControl(specChanged: Boolean = false) {
        if (!::effect.isInitialized) return
        pause.text = if (paused) "播放" else "暂停"
        session?.let { s ->
            s.control = OwnedPlaybackSession.Control(paused, effect.isChecked && acknowledged,
                if (specChanged || s.control.spec == null) spec() else s.control.spec)
            s.wake()
        }
        overlay.invalidate()
    }
    private fun show(s: OwnedPlaybackSession.Snapshot) {
        latest = s
        overlay.geometry = s.geometry; overlay.active = s.active; overlay.invalidate()
        if (!seeking && s.durationUs > 0) seek.progress = (s.ptsUs * 1000 / s.durationUs).toInt().coerceIn(0,1000)
        if (s.ended) { paused = true; updateControl() }
        val label = if (s.backend == "npu_qnn_htp") "QNN HTP（无 CPU 推理回退）" else "原画直通（不是 NPU）"
        status.text = "后端：$label\n原因：${s.reason} · ${s.ptsUs.coerceAtLeast(0)/1_000_000}s/${s.durationUs/1_000_000}s\n" +
            "已标注 ${selected.size} 处 · 显示 ${s.frames} 帧 / 过期跳过 ${s.skipped} 帧 · 推理 ${s.inferences} 次\n" +
            "推理 p95 %.1fms · 处理/显示提交 p95 %.1fms\n跟踪 ${s.track} · 生效 ${s.active.size} 处\n".format(s.inferP95Ms, s.frameP95Ms) +
            "超预算/严重温控/低电量时停用，关开开关重试。系统省电仅发 QNN 提示，非功耗实测；切后台自动暂停。"
    }

    private inner class Editor : View(this@OwnedVideoActivity) {
        var geometry: VideoGeometry? = null
        var active = emptyList<NormRect>()
        private val paint = Paint().apply { style=Paint.Style.STROKE; strokeWidth=3f }
        private var down: Pair<Double,Double>? = null
        private var draft: NormRect? = null
        override fun onDraw(canvas: Canvas) {
            val g = geometry ?: return
            paint.color=Color.CYAN; selected.forEach { canvas.drawRect(g.screen(it), paint) }
            paint.color=Color.GREEN; active.forEach { canvas.drawRect(g.screen(it), paint) }
            paint.color=Color.YELLOW; draft?.let { canvas.drawRect(g.screen(it), paint) }
        }
        override fun onTouchEvent(e: MotionEvent): Boolean {
            val g = geometry ?: return false
            if (!editing || !paused) return false
            when(e.actionMasked) {
                MotionEvent.ACTION_DOWN -> { if (!g.box.contains(e.x,e.y)) return false; down=g.point(e.x,e.y); parent.requestDisallowInterceptTouchEvent(true) }
                MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
                    val a=down ?: return true; val b=g.point(e.x,e.y)
                    draft=NormRect(minOf(a.first,b.first),minOf(a.second,b.second),kotlin.math.abs(a.first-b.first),kotlin.math.abs(a.second-b.second))
                    if (e.actionMasked == MotionEvent.ACTION_UP) {
                        draft?.takeIf { it.w*g.fw >= 6 && it.h*g.fh >= 6 }?.let {
                            selected = if(mode==2) listOf(it) else (selected+it).take(8)
                            updateControl(specChanged = true)
                        }
                        down=null; draft=null; performClick()
                    }
                }
                MotionEvent.ACTION_CANCEL -> { down=null; draft=null }
            }
            invalidate(); return true
        }
        override fun performClick(): Boolean { super.performClick(); return true }
    }
}
