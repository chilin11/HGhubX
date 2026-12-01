package com.hghubx.video.video

import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import com.hghubx.video.frame.I420Frame
import java.io.Closeable
import java.io.File
import java.io.FileDescriptor
import java.nio.ByteBuffer

/* 纯数据面的 MP4 读写：MediaExtractor/MediaCodec/MediaMuxer，缓冲区模式。
 * 不创建播放器、不使用 Surface、不打开任何音频输出设备——解码出的只有内存里的 YUV 帧。 */

private const val TIMEOUT_US = 10_000L

private fun copyPlaneIn(p: Image.Plane, dst: ByteArray, w: Int, h: Int, x0: Int, y0: Int, row: ByteArray) {
    val buf = p.buffer; val rs = p.rowStride; val ps = p.pixelStride
    for (y in 0 until h) {
        val base = (y0 + y) * rs + x0 * ps
        if (ps == 1) {
            buf.position(base); buf.get(dst, y * w, w)
        } else {
            val len = minOf((w - 1) * ps + 1, buf.limit() - base)
            buf.position(base); buf.get(row, 0, len)
            var i = 0; var o = y * w
            while (i < len) { dst[o++] = row[i]; i += ps }
        }
    }
}

private fun copyPlaneOut(src: ByteArray, p: Image.Plane, w: Int, h: Int) {
    val buf = p.buffer; val rs = p.rowStride; val ps = p.pixelStride
    for (y in 0 until h) {
        val base = y * rs
        if (ps == 1) { buf.position(base); buf.put(src, y * w, w) }
        else { var o = y * w; var i = base; for (x in 0 until w) { buf.put(i, src[o++]); i += ps } }
    }
}

class VideoInfo(val width: Int, val height: Int, val rotation: Int, val durationUs: Long, val frameRate: Int, val bitrate: Int, val mime: String, val audioTracks: Int,
    val bt709: Boolean = false, val fullRange: Boolean = false, val hdr: Boolean = false)

/** 逐帧解码视频轨到 I420Frame。 */
class Mp4VideoReader private constructor(private val extractor: MediaExtractor) : Closeable {
    constructor(path: String) : this(MediaExtractor().also { it.setDataSource(path) })
    constructor(fd: FileDescriptor) : this(MediaExtractor().also { it.setDataSource(fd) })

    val info: VideoInfo
    val decoderName: String
    private val codec: MediaCodec
    private val bi = MediaCodec.BufferInfo()
    private var inputDone = false
    private var outputDone = false
    private var row = ByteArray(0)

    init {
        var track = -1; var audio = 0
        var fmt: MediaFormat? = null
        for (i in 0 until extractor.trackCount) {
            val f = extractor.getTrackFormat(i)
            val mime = f.getString(MediaFormat.KEY_MIME) ?: ""
            if (mime.startsWith("video/") && track < 0) { track = i; fmt = f } else if (mime.startsWith("audio/")) audio++
        }
        val f = fmt ?: throw IllegalArgumentException("no video track")
        extractor.selectTrack(track)
        fun int(k: String, d: Int) = if (f.containsKey(k)) runCatching { f.getInteger(k) }.getOrDefault(d) else d
        val mime = f.getString(MediaFormat.KEY_MIME)!!
        info = VideoInfo(
            f.getInteger(MediaFormat.KEY_WIDTH), f.getInteger(MediaFormat.KEY_HEIGHT), int(MediaFormat.KEY_ROTATION, 0),
            if (f.containsKey(MediaFormat.KEY_DURATION)) f.getLong(MediaFormat.KEY_DURATION) else 0L,
            int(MediaFormat.KEY_FRAME_RATE, 30).coerceIn(1, 240), int(MediaFormat.KEY_BIT_RATE, 0), mime, audio,
            int(MediaFormat.KEY_COLOR_STANDARD, 0) == MediaFormat.COLOR_STANDARD_BT709,
            int(MediaFormat.KEY_COLOR_RANGE, 0) == MediaFormat.COLOR_RANGE_FULL,
            int(MediaFormat.KEY_COLOR_STANDARD, 0) == MediaFormat.COLOR_STANDARD_BT2020 ||
                int(MediaFormat.KEY_COLOR_TRANSFER, 0) in listOf(MediaFormat.COLOR_TRANSFER_ST2084, MediaFormat.COLOR_TRANSFER_HLG))
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        codec = MediaCodec.createDecoderByType(mime)
        codec.configure(f, null, null, 0) // 无 Surface：输出留在内存
        codec.start()
        decoderName = codec.name
    }

    /** 解下一帧到 dst（尺寸须为 info.width×info.height）。返回显示时间戳（微秒），流结束返回 -1。 */
    fun seekTo(ptsUs: Long) {
        extractor.seekTo(ptsUs.coerceAtLeast(0), MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        codec.flush()
        inputDone = false; outputDone = false
    }

    fun next(dst: I420Frame, cancelled: () -> Boolean = { false }): Long {
        while (!outputDone && !cancelled()) {
            if (!inputDone) {
                val ii = codec.dequeueInputBuffer(TIMEOUT_US)
                if (ii >= 0) {
                    val n = extractor.readSampleData(codec.getInputBuffer(ii)!!, 0)
                    if (n < 0) { codec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inputDone = true }
                    else { codec.queueInputBuffer(ii, 0, n, extractor.sampleTime, 0); extractor.advance() }
                }
            }
            val oi = codec.dequeueOutputBuffer(bi, TIMEOUT_US)
            if (oi >= 0) {
                if (bi.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outputDone = true
                if (bi.size > 0) {
                    try {
                        val img = codec.getOutputImage(oi) ?: throw IllegalStateException("decoder gave no Image")
                        try {
                            val crop = img.cropRect
                            require(crop.width() == dst.width && crop.height() == dst.height) { "frame ${crop.width()}x${crop.height()} != ${dst.width}x${dst.height}" }
                            val need = img.planes.maxOf { it.rowStride } + 8
                            if (row.size < need) row = ByteArray(need)
                            copyPlaneIn(img.planes[0], dst.y, dst.width, dst.height, crop.left, crop.top, row)
                            copyPlaneIn(img.planes[1], dst.u, dst.cw, dst.ch, crop.left / 2, crop.top / 2, row)
                            copyPlaneIn(img.planes[2], dst.v, dst.cw, dst.ch, crop.left / 2, crop.top / 2, row)
                            return bi.presentationTimeUs
                        } finally { img.close() }
                    } finally { codec.releaseOutputBuffer(oi, false) }
                }
                codec.releaseOutputBuffer(oi, false)
            }
        }
        return -1
    }

    override fun close() {
        runCatching { codec.stop() }; runCatching { codec.release() }; runCatching { extractor.release() }
    }
}

/** 把 I420Frame 逐帧编码为 H.264 并写入 MP4。默认只有视频轨；audioFrom 非空时把源文件的音轨样本原样拷贝（不解码、不播放）。 */
class Mp4VideoWriter(
    out: File, private val width: Int, private val height: Int, fps: Int, bitrate: Int, rotation: Int = 0,
    private val audioFrom: (() -> MediaExtractor)? = null,
) : Closeable {
    private val muxer = MediaMuxer(out.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
    private val codec: MediaCodec
    val encoderName: String
    private val bi = MediaCodec.BufferInfo()
    private var videoTrack = -1
    private var started = false
    private var audioExtractor: MediaExtractor? = null
    private val audioMap = HashMap<Int, Int>()
    var audioTracksCopied = 0; private set
    var framesWritten = 0; private set

    init {
        require(width % 2 == 0 && height % 2 == 0) { "odd video size ${width}x$height is not supported" }
        val f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height)
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        f.setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
        f.setInteger(MediaFormat.KEY_FRAME_RATE, fps)
        f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        codec.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        codec.start()
        encoderName = codec.name
        if (rotation != 0) muxer.setOrientationHint(rotation)
    }

    fun write(frame: I420Frame, ptsUs: Long) {
        while (true) {
            val ii = codec.dequeueInputBuffer(TIMEOUT_US)
            if (ii >= 0) {
                val img = codec.getInputImage(ii) ?: throw IllegalStateException("encoder gave no input Image")
                copyPlaneOut(frame.y, img.planes[0], width, height)
                copyPlaneOut(frame.u, img.planes[1], frame.cw, frame.ch)
                copyPlaneOut(frame.v, img.planes[2], frame.cw, frame.ch)
                codec.queueInputBuffer(ii, 0, width * height * 3 / 2, ptsUs, 0)
                framesWritten++
                drain(false)
                return
            }
            drain(false)
        }
    }

    private fun drain(eos: Boolean) {
        while (true) {
            val oi = codec.dequeueOutputBuffer(bi, if (eos) TIMEOUT_US else 0)
            when {
                oi == MediaCodec.INFO_TRY_AGAIN_LATER -> if (!eos) return
                oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    videoTrack = muxer.addTrack(codec.outputFormat)
                    audioFrom?.let { open ->
                        val ex = open(); audioExtractor = ex
                        for (i in 0 until ex.trackCount) {
                            val af = ex.getTrackFormat(i)
                            if ((af.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/"))
                                runCatching { audioMap[i] = muxer.addTrack(af) } // 容器不支持的音频编码就跳过
                        }
                    }
                    muxer.start(); started = true
                }
                oi >= 0 -> {
                    val buf: ByteBuffer = codec.getOutputBuffer(oi)!!
                    if (bi.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) bi.size = 0
                    if (bi.size > 0 && started) muxer.writeSampleData(videoTrack, buf, bi)
                    val end = bi.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
                    codec.releaseOutputBuffer(oi, false)
                    if (end) return
                }
            }
        }
    }

    /** 结束编码、拷贝音轨样本（若有）并封口。 */
    fun finish() {
        while (true) {
            val ii = codec.dequeueInputBuffer(TIMEOUT_US)
            if (ii >= 0) { codec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); break }
            drain(false)
        }
        drain(true)
        val ex = audioExtractor
        if (ex != null && started && audioMap.isNotEmpty()) {
            val buf = ByteBuffer.allocate(1 shl 20)
            val info = MediaCodec.BufferInfo()
            for ((src, dst) in audioMap) {
                audioMap.keys.forEach { ex.unselectTrack(it) }
                ex.selectTrack(src); ex.seekTo(0, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
                while (true) {
                    val n = ex.readSampleData(buf, 0)
                    if (n < 0) break
                    info.set(0, n, ex.sampleTime, if (ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                    muxer.writeSampleData(dst, buf, info)
                    ex.advance()
                }
                audioTracksCopied++
            }
        }
        if (started) muxer.stop()
    }

    override fun close() {
        runCatching { codec.stop() }; runCatching { codec.release() }
        runCatching { muxer.release() }; runCatching { audioExtractor?.release() }
    }
}

/** 文件里各轨的 MIME（自测用它断言“没有音轨”）。 */
fun trackMimes(path: String): List<String> {
    val ex = MediaExtractor()
    try {
        ex.setDataSource(path)
        return (0 until ex.trackCount).map { ex.getTrackFormat(it).getString(MediaFormat.KEY_MIME) ?: "?" }
    } finally { ex.release() }
}
