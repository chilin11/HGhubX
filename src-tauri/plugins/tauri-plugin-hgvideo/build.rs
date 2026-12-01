fn main() {
    tauri_plugin::Builder::new(&["open_owned", "probe", "auto_prepare", "auto_frame", "auto_stop"])
        .android_path("android")
        .build();
}
