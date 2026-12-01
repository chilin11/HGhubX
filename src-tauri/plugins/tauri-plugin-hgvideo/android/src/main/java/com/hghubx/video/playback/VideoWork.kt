package com.hghubx.video.playback

import java.util.concurrent.Executors

/** Both entry points share one owner thread: QNN loading, calls and release never overlap. */
object VideoWork {
    val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "hgvideo").apply { isDaemon = true } }
}
