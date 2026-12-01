package com.hghubx.video

import android.app.Activity
import android.content.Intent
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import androidx.appcompat.app.AppCompatActivity
import com.hghubx.video.playback.AutoFrameProcessor
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.hghubx.video.playback.OwnedVideoActivity

@InvokeArg
class AutoArgs {
    var token: String = ""
    var rights: Boolean = false
    var seq: Long = 0
    var time: Double = 0.0
    var png: String = ""
}

@TauriPlugin
class HgVideoPlugin(private val host: Activity) : Plugin(host) {
    private val auto = AutoFrameProcessor(host.applicationContext)

    override fun onPause(activity: AppCompatActivity) { auto.stop() }
    override fun onDestroy(activity: AppCompatActivity) { auto.stop() }

    @Command
    fun autoPrepare(invoke: Invoke) {
        val args=invoke.parseArgs(AutoArgs::class.java)
        auto.prepare(args.token,args.rights) { invoke.resolve(JSObject(it.toString())) }
    }

    @Command
    fun autoFrame(invoke: Invoke) {
        val args=invoke.parseArgs(AutoArgs::class.java)
        auto.frame(args.token,args.seq,args.time,args.png) { invoke.resolve(JSObject(it.toString())) }
    }

    @Command
    fun autoStop(invoke: Invoke) {
        val args=invoke.parseArgs(AutoArgs::class.java)
        auto.stop(args.token)
        invoke.resolve()
    }

    // Cheap presence response only. Actual HTP/model/golden validation happens after local selection
    // and rights confirmation inside OwnedVideoActivity, never on opening a WebView page.
    @Command
    fun probe(invoke: Invoke) {
        val npu = JSObject().apply {
            put("usable", false)
            put("reason", "native_player_required")
        }
        invoke.resolve(JSObject().apply { put("npu", npu) })
    }

    @Command
    fun openOwned(invoke: Invoke) {
        host.runOnUiThread {
            try {
                host.startActivity(Intent(host, OwnedVideoActivity::class.java))
                invoke.resolve()
            } catch (_: Exception) { invoke.reject("native_player_open_failed") }
        }
    }
}
