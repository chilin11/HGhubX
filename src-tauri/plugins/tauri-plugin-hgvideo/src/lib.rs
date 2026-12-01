use tauri::{plugin::{Builder, PluginHandle, TauriPlugin}, AppHandle, Manager, Runtime};

struct HgVideo<R: Runtime>(PluginHandle<R>);

// No URL/path argument by design: only the native system document picker can select input.
#[tauri::command]
async fn open_owned<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let _: serde_json::Value = app.state::<HgVideo<R>>().0
        .run_mobile_plugin("openOwned", ())
        .map_err(|e| e.to_string())?;
    Ok(())
}

// Presence/status only: never compile a graph or imply that the WebView uses the NPU.
#[tauri::command]
async fn probe<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value, String> {
    app.state::<HgVideo<R>>().0
        .run_mobile_plugin("probe", ())
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize, serde::Deserialize)]
struct AutoRequest {
    token: String,
    #[serde(default)] rights: bool,
    #[serde(default)] seq: u64,
    #[serde(default)] time: f64,
    #[serde(default)] png: String,
}

fn validate(request: &AutoRequest) -> Result<(), String> {
    if request.token.is_empty() || request.token.len() > 80
        || !request.token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || request.png.len() > 1_400_000 || !request.time.is_finite() || request.time < 0.0
        || request.seq > i64::MAX as u64 {
        return Err("invalid_frame_request".into());
    }
    Ok(())
}

#[tauri::command]
async fn auto_prepare<R: Runtime>(app: AppHandle<R>, request: AutoRequest) -> Result<serde_json::Value, String> {
    validate(&request)?;
    app.state::<HgVideo<R>>().0.run_mobile_plugin("autoPrepare", request).map_err(|e| e.to_string())
}

#[tauri::command]
async fn auto_frame<R: Runtime>(app: AppHandle<R>, request: AutoRequest) -> Result<serde_json::Value, String> {
    validate(&request)?;
    app.state::<HgVideo<R>>().0.run_mobile_plugin("autoFrame", request).map_err(|e| e.to_string())
}

#[tauri::command]
async fn auto_stop<R: Runtime>(app: AppHandle<R>, request: AutoRequest) -> Result<(), String> {
    validate(&request)?;
    let _: serde_json::Value = app.state::<HgVideo<R>>().0.run_mobile_plugin("autoStop", request).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("hgvideo")
        .invoke_handler(tauri::generate_handler![open_owned, probe, auto_prepare, auto_frame, auto_stop])
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.hghubx.video", "HgVideoPlugin")?;
            app.manage(HgVideo(handle));
            Ok(())
        })
        .build()
}
