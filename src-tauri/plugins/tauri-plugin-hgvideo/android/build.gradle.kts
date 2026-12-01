plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

// 运行库版本锁定在这里，同时写进 BuildConfig 供探测结果如实上报。
// onnxruntime-android-qnn 1.29.0 的 POM 依赖 com.qualcomm.qti:qnn-runtime:2.42.0
// （Qualcomm AI Model Hub License；见 docs/watermark-npu-design.md §13）。
val ortQnnVersion = "1.29.0"
val qnnRuntimeVersion = "2.42.0"

// 在 Tauri 生成的工程里存在 :tauri-android；tools/npu-selftest 独立构建时不存在，此时不编译插件入口。
val inTauri = findProject(":tauri-android") != null

android {
    namespace = "com.hghubx.video"
    compileSdk = 35

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
        buildConfigField("String", "ORT_VERSION", "\"$ortQnnVersion\"")
        buildConfigField("String", "QNN_RUNTIME_VERSION", "\"$qnnRuntimeVersion\"")
    }
    buildFeatures { buildConfig = true }

    sourceSets {
        getByName("main") {
            // 插件入口依赖 :tauri-android，单独放在 src/tauri，独立自测构建时不编译
            if (inTauri) java.srcDir("src/tauri/java")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions { jvmTarget = "1.8" }
}

// qnn-runtime 的 AAR 带了 V66–V81 全部代际的库（约 190 MB）。这里不直接依赖它，
// 而是从同一个 Maven 制品里只取已验证 SoC 需要的那几份，避免把无用的库打进 APK。
// libQnnHtpPrepare.so（约 84 MB）用于设备端在线编译计算图；改用预编译上下文后可去掉（未做）。
val qnnAar: Configuration by configurations.creating { isTransitive = false }
val qnnLibNames = listOf(
    "libQnnHtp.so", "libQnnSystem.so", "libQnnHtpPrepare.so",
    "libQnnHtpV79Stub.so", "libQnnHtpV79Skel.so", // SM8750
)
val qnnLibsDir = layout.buildDirectory.dir("qnnLibs")
val extractQnnLibs = tasks.register<Copy>("extractQnnLibs") {
    from({ zipTree(qnnAar.singleFile) }) {
        include(qnnLibNames.map { "jni/arm64-v8a/$it" })
        eachFile { path = "arm64-v8a/$name" }
        includeEmptyDirs = false
    }
    into(qnnLibsDir)
}
android.sourceSets.getByName("main").jniLibs.srcDir(qnnLibsDir)
tasks.matching { it.name.startsWith("merge") && it.name.contains("JniLibFolders") }.configureEach { dependsOn(extractQnnLibs) }

// Opt-in model delivery, never fetch a model or accept a license implicitly during a build.
// Without this property the native page still opens but reports model_missing on enable.
val modelSource = providers.gradleProperty("hgvideoModelDir").orElse(providers.environmentVariable("HGVIDEO_MODEL_DIR"))
val modelAssets = layout.buildDirectory.dir("ownedModelAssets")
val stageOwnedModel = tasks.register<Sync>("stageOwnedModel") {
    if (modelSource.isPresent) from(modelSource.get()) {
        include("manifest.json", "aotgan.onnx", "aotgan.data", "golden.bin")
        into("wm-models/aotgan-256-htp16")
    }
    into(modelAssets)
}
android.sourceSets.getByName("main").assets.srcDir(modelAssets)
tasks.matching { it.name.startsWith("merge") && it.name.endsWith("Assets") }.configureEach { dependsOn(stageOwnedModel) }

// Optional, publisher-reviewed detector; never fetch weights or infer redistribution permission.
val detectorSource = providers.environmentVariable("HGVIDEO_DETECTOR_DIR")
val detectorAssets = layout.buildDirectory.dir("autoDetectorAssets")
val stageAutoDetector = tasks.register("stageAutoDetector") {
    inputs.property("source", detectorSource.orElse(""))
    if (detectorSource.isPresent) inputs.dir(detectorSource.get())
    outputs.dir(detectorAssets)
    doLast {
        // Sync may skip a NO-SOURCE task and leave a previous personal model in its output.
        // Explicitly clear staging on opt-out; never let a later ordinary build inherit these weights.
        val target = detectorAssets.get().asFile
        project.delete(target)
        target.mkdirs()
        if (detectorSource.isPresent) project.copy {
            from(detectorSource.get()) {
                include("manifest.json", "detector.onnx", "golden.bin", "LICENSE.txt")
                into("wm-models/auto-detector-v1")
            }
            into(target)
        }
    }
}
android.sourceSets.getByName("main").assets.srcDir(detectorAssets)
tasks.matching { it.name.startsWith("merge") && it.name.endsWith("Assets") }.configureEach { dependsOn(stageAutoDetector) }
// Release lint consumes the registered asset directories before mergeReleaseAssets.
tasks.matching { it.name.contains("lint", ignoreCase = true) }.configureEach { dependsOn(stageOwnedModel, stageAutoDetector) }

dependencies {
    testImplementation("junit:junit:4.13.2")
    // QNN EP 只有 arm64-v8a 的原生库；其它 ABI 上探测会报 abi_not_arm64 / runtime_libs_missing。
    api("com.microsoft.onnxruntime:onnxruntime-android-qnn:$ortQnnVersion") {
        exclude(group = "com.qualcomm.qti", module = "qnn-runtime")
    }
    qnnAar("com.qualcomm.qti:qnn-runtime:$qnnRuntimeVersion@aar")
    if (inTauri) {
        implementation(project(":tauri-android"))
        // Plugin lifecycle callback types are not exported by tauri-android's implementation deps.
        implementation("androidx.appcompat:appcompat:1.7.1")
    }
}
