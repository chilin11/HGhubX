package com.hghubx.video.playback

import android.content.Context
import android.os.Build
import android.os.Process
import android.os.PowerManager
import com.hghubx.video.infer.*
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Trusted APK assets only. No model path or provider URL comes from JavaScript or Intent extras. */
object PlaybackBackend {
    private const val ID = "aotgan-256-htp16"
    fun open(ctx: Context): OrtBackend {
        check(Build.SUPPORTED_ABIS.firstOrNull() == "arm64-v8a" && Process.is64Bit()) { "abi_not_arm64" }
        val arch = OrtRuntime.HTP_ARCH[OrtRuntime.socModel()] ?: error("soc_unsupported")
        val manufacturer = OrtRuntime.socManufacturer()
        check(manufacturer.equals("QTI", true) || manufacturer.contains("Qualcomm", true)) { "soc_unsupported" }
        val libs = OrtRuntime.prepareLibs(ctx, arch)
        check(libs.missing.isEmpty() && libs.skelDir != null) { "runtime_libs_missing" }
        val prefix = "wm-models/$ID"
        val names = ctx.assets.list(prefix)?.toList().orEmpty()
        check(ModelManifest.FILE in names) { "model_missing" }
        val dir = File(ctx.noBackupFilesDir, "owned-models/$ID").apply { mkdirs() }
        // Refresh from this APK each session; replacement cannot race a running session (global worker).
        for (name in names) {
            check(!name.contains('/') && !name.contains("..")) { "bad_model_asset" }
            val out = File(dir, name)
            val tmp = File(dir, "$name.tmp")
            ctx.assets.open("$prefix/$name").use { input -> tmp.outputStream().use { input.copyTo(it) } }
            check(tmp.renameTo(out)) { "model_copy_failed" }
        }
        val manifest = ModelManifest.load(dir)
        check(manifest.id == ID && manifest.purpose == "inpaint" && OrtRuntime.socModel() in manifest.socs) { "model_incompatible" }
        check(manifest.verify(dir) == null) { "model_hash_mismatch" }
        check(manifest.inputs.map { it.name }.toSet() == setOf("image", "mask") && manifest.inputSize == 256) { "model_incompatible" }
        val saver = (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).isPowerSaveMode
        val backend = OrtBackend(ctx, dir, manifest, ExecDevice.HTP,
            OrtRuntime.Options(perfMode = if (saver) "power_saver" else "balanced"), libs.skelDir)
        try {
            backend.open() // Strict HTP only, session.disable_cpu_ep_fallback=1.
            for (spec in manifest.inputs) CapabilityProbe.fillInput(spec, backend.input(spec.name))
            val out = ByteBuffer.allocateDirect(backend.outputCount * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()
            backend.run(out)
            val golden = manifest.golden ?: error("golden_missing")
            val (mean, max) = CapabilityProbe.compareGolden(out, manifest.outputShape, File(dir, golden.file), golden)
            check(mean <= golden.meanAbsTol && max <= golden.maxAbsTol) { "golden_mismatch" }
            return backend
        } catch (e: Throwable) { backend.release(); throw e }
    }
}
