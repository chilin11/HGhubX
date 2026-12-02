fn main() {
    // 前端资源是 `tauri::generate_context!` 在**编译期**嵌进二进制的（移动端也是打进 .so）。
    // cargo 默认不会因为 `dist/` 变化就重编这个 crate，于是「前端改了、包没变」——
    // 打出来的 APK 里还是旧界面，而且从包哈希上看不出问题（资源是压缩存储的）。
    // 这里显式声明依赖，保证 dist 一更新就重新嵌入。
    println!("cargo:rerun-if-changed=../dist");
    println!("cargo:rerun-if-changed=../dist/index.html");
    println!("cargo:rerun-if-changed=tauri.conf.json");

    tauri_build::build()
}
