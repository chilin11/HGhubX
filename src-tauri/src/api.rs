//! 业务命令：登录 / 列表 / 详情 / 播放 / 互动。

use crate::net::{base, edge};
use crate::session::SessionStore;
use serde_json::{json, Value};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

pub struct Api {
    pub session: SessionStore,
}

impl Api {
    pub fn new() -> Self {
        Self {
            session: SessionStore::new(),
        }
    }

    /// POST 信封：新播放接口 /api/videos/{id}/episodes/{ep}/playback 需要。
    async fn post(&self, path: &str, body: Option<Value>) -> Result<Value, String> {
        let origin = base();
        let token = self.session.token(&origin);
        edge(&origin, "POST", path, body, token.as_deref()).await
    }

    async fn get(&self, path: &str) -> Result<Value, String> {
        let origin = base();
        let token = self.session.token(&origin);
        edge(&origin, "GET", path, None, token.as_deref()).await
    }

    async fn authed(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        let origin = base();
        let token = self
            .session
            .token(&origin)
            .ok_or_else(|| "请先登录".to_string())?;
        edge(&origin, method, path, body, Some(&token)).await
    }
}

/// API/运行错误与自检统一写入 debug.log，每行附 RFC 3339 UTC 时间和进程编号。
#[tauri::command]
pub async fn debug_log(app: tauri::AppHandle, msg: String) -> Result<(), String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::logging::append_debug(&dir, &msg)
}

/// 网络自检：系统代理 / DNS / 连通性快照，用于远程定位「打不开」。
#[tauri::command]
pub async fn net_diag() -> Result<Value, String> {
    Ok(crate::net::diagnose().await)
}

/* ───────────────────────── 线路（数据源） ───────────────────────── */

/// 当前线路 + 固定线路清单（镜像线路另外按需拉取）。
#[tauri::command]
pub async fn line_state() -> Result<Value, String> {
    Ok(json!({
        "base": base(),
        "default": crate::net::DEFAULT_BASE,
        "fixed": crate::lines::fixed(),
    }))
}

/// 只校验视频源地址（添加/编辑镜像时用）：纯本地规则，不发请求、不带凭据、不切换、不落盘。
#[tauri::command]
pub fn line_validate(url: String) -> Result<String, String> {
    crate::net::validate_base(&url)
}

/// 手动切换视频源：任何通过 `normalize_base` 的 HTTPS 站点地址（禁止内网）。
/// 地址变了就清会话：旧源的登录凭据不跟着地址走；用户添加的地址也不会变成可信来源。
#[tauri::command]
pub async fn line_set(state: State<'_, Api>, url: String) -> Result<String, String> {
    // 切换阶段仍做最终校验（与添加时同一函数），不信任前端或已保存的列表
    let next = crate::net::validate_base(&url)?;
    let previous = base();
    let applied = crate::net::set_base(&next)?;
    if previous != applied {
        state.session.clear();
    }
    Ok(applied)
}

/// 从地址发布页抓镜像线路（只在用户点开「线路」时调用）。
#[tauri::command]
pub async fn line_mirrors() -> Result<Value, String> {
    // 用户手动点「刷新 / 打开线路」时重新读一次系统代理：代理软件开关过之后旧客户端会卡死
    crate::net::refresh_client();
    crate::lines::mirrors().await
}

/// 可达性探测：只报结果，不做自动检查 / 自动切换。
#[tauri::command]
pub async fn line_probe(urls: Vec<String>) -> Result<Value, String> {
    crate::net::refresh_client();
    Ok(crate::lines::probe(urls).await)
}

/// 自动选线（已停用）：保留命令签名，只返回探测结果，不切换视频源。
#[tauri::command]
pub async fn line_auto() -> Result<Value, String> {
    crate::net::refresh_client();
    let pick = crate::lines::auto_pick().await;
    // 自动选线已停用：只报告结果，绝不替用户切换视频源。
    Ok(json!({
        "previous": base(),
        "base": crate::net::base(),
        "switched": false,
        "pick": pick,
    }))
}

/// 当前走的是镜像时，敲一次主站：通了就切回（不清会话）。
///
/// 和 [`line_auto`] 的分工：[`line_auto`] 是「整体比一次」，要抓发布页；
/// 这个只问一句「主站现在通不通」，代价一个请求，可以频繁调用。
#[tauri::command]
pub async fn line_try_main() -> Result<Value, String> {
    crate::net::refresh_client();
    let probe = crate::lines::try_main().await;
    // 只报告，不自动切回主站：视频源只允许用户手动确认切换。
    let previous = base();
    let switched = false;
    Ok(json!({
        "previous": previous,
        "base": crate::net::base(),
        "switched": switched,
        "probe": probe,
    }))
}

/* ───────────────────────── 更新检查 ───────────────────────── */

const REPO: &str = "zxsos/HGhubX";

fn ver_parts(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .map(|s| s.trim().parse::<u64>().unwrap_or(0))
        .collect()
}

/// 只比较数字段：`v1.2.0` > `1.1.9`；解析不出的段按 0 处理。
fn is_newer(latest: &str, current: &str) -> bool {
    let (a, b) = (ver_parts(latest), ver_parts(current));
    for i in 0..a.len().max(b.len()) {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 从 tag / name 里取出 `x.y.z`。
///
/// 我们的 tag 是 `hgfix-1.2.1-r5`，上游是 `v1.2.0`，release name 是 `HGhubX 1.2.1+hg.1`。
/// 直接拿去比会从第一位就判负（`hgfix-1` 解析成 0），所以先抠出版本号。
fn version_in(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if !chars[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        let mut dots = 0;
        let mut j = i;
        while j < chars.len() && (chars[j].is_ascii_digit() || (chars[j] == '.' && dots < 2)) {
            if chars[j] == '.' {
                dots += 1;
            }
            j += 1;
        }
        if dots == 2 {
            return chars[start..j].iter().collect();
        }
        i = j.max(i + 1);
    }
    String::new()
}

/// 线路体检：探一次 `/api/videos`，和自动选线用同一个判据。
#[tauri::command]
pub async fn line_health() -> Result<Value, String> {
    Ok(crate::lines::health().await)
}
/// 对比 GitHub Release 的 tag 与当前版本（未认证 60 次/小时/IP，够用）。
#[tauri::command]
pub async fn check_update() -> Result<Value, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let resp = crate::net::get(
        &url,
        std::time::Duration::from_secs(12),
        Some("application/vnd.github+json"),
        None,
    )
    .await?;

    let status = resp.status();
    if status.as_u16() == 404 {
        // 还没发过 release
        return Ok(json!({
            "current": current, "latest": "", "has_update": false,
            "url": format!("https://github.com/{REPO}/releases"),
        }));
    }
    if !status.is_success() {
        return Err(format!("GitHub 返回 HTTP {status}"));
    }

    let v: Value = resp.json().await.map_err(|e| crate::net::err_text(&e))?;
    let tag = v
        .get("tag_name")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let html = v
        .get("html_url")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("https://github.com/{REPO}/releases"));
    let notes = v.get("body").and_then(|x| x.as_str()).unwrap_or("");
    // tag 是 `hgfix-1.2.1-r5`，不能直接拿整串比大小
    let latest = {
        let found = version_in(&tag);
        if found.is_empty() {
            tag.trim_start_matches(['v', 'V']).to_string()
        } else {
            found
        }
    };

    // 顺手把「这个平台该下哪个包」挑出来，前端好直接应用内更新
    let assets = v.get("assets").and_then(Value::as_array).cloned().unwrap_or_default();
    let asset = assets
        .iter()
        .filter_map(|a| {
            let name = a.get("name").and_then(Value::as_str)?;
            let url = a.get("browser_download_url").and_then(Value::as_str)?;
            Some((name.to_string(), url.to_string()))
        })
        .filter(|(n, _)| asset_rank(n) > 0)
        .max_by_key(|(n, _)| asset_rank(n));
    Ok(json!({
        "current": current,
        "latest": latest,
        "tag": tag,
        "has_update": !latest.is_empty() && is_newer(&latest, &current),
        "asset": asset.map(|(name, url)| json!({ "name": name, "url": url })),
        "url": html,
        "name": v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
        "published_at": v.get("published_at").and_then(|x| x.as_str()).unwrap_or(""),
        "notes": notes.chars().take(800).collect::<String>(),
    }))
}

/// 用系统默认浏览器打开链接（只允许 http/https）。
/// 这个平台该更新哪个包，数字越大越优先。
///
/// 安卓的 release 里同时有 arm64 / arm(v7) / x86_64 三个 apk，光看「是不是 apk」
/// 会先撞上 armv7 那个，64 位机器就降到 32 位跑了。所以按架构给分，取最高。
fn asset_rank(name: &str) -> u8 {
    let n = name.to_ascii_lowercase();
    if cfg!(target_os = "android") {
        if !n.ends_with(".apk") {
            0
        } else if cfg!(target_arch = "aarch64") {
            if n.contains("arm64") || n.contains("aarch64") {
                3
            } else {
                1
            }
        } else if cfg!(target_arch = "x86_64") {
            if n.contains("x86_64") {
                3
            } else {
                1
            }
        } else if n.contains("x86") || n.contains("arm64") {
            1
        } else {
            2
        }
    } else if cfg!(target_os = "windows") {
        if n.ends_with(".exe") { 3 } else { 0 }
    } else if cfg!(target_os = "macos") {
        if n.ends_with(".dmg") { 3 } else { 0 }
    } else if n.ends_with(".deb") {
        3
    } else if n.ends_with(".appimage") {
        2
    } else {
        0
    }
}

#[tauri::command]
pub async fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let target = crate::network_policy::parse_target(&url)?;
    // 固定使用默认处理器；不向前端暴露可指定程序的 opener 命令。
    app.opener()
        .open_url(target.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// 切换移动端屏幕方向（iOS 原生旋转：横屏 Landscape / 竖屏 Portrait）。
#[tauri::command]
pub async fn set_orientation(app: tauri::AppHandle, landscape: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let _ = app.run_on_main_thread(move || {
            request_ios_orientation(landscape);
        });
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, landscape);
    }
    Ok(())
}

/// iOS 专用：切换 WKWebView 文本交互。
/// 主界面默认关闭以消除长按快进时的系统放大镜；输入框聚焦时前端调用此命令重新打开，
/// 失焦后再关闭，避免影响搜索/评论/登录等文本输入。
#[tauri::command]
pub fn set_text_interaction(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            crate::ios_layout::set_text_interaction_on_webview(window.as_ref(), enabled);
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (&app, enabled);
    }
    Ok(())
}

#[cfg(target_os = "ios")]
fn request_ios_orientation(landscape: bool) {
    use std::ffi::{c_char, c_void};
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    unsafe {
        let msg0: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg0_usize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_usize: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg2_ptr: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_void: unsafe extern "C" fn(*mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());

        // iOS 16+ UIWindowScene.requestGeometryUpdateWithPreferences:errorHandler:
        // UIInterfaceOrientationMaskPortrait = 1 << 1 = 2
        // UIInterfaceOrientationMaskLandscapeRight = 1 << 3 = 8
        let mask: usize = if landscape { 8 } else { 2 };
        let prefs_cls = objc_getClass(b"UIWindowSceneGeometryPreferencesIOS\0".as_ptr() as *const c_char);
        let app_cls = objc_getClass(b"UIApplication\0".as_ptr() as *const c_char);
        if !prefs_cls.is_null() && !app_cls.is_null() {
            let sel_alloc = sel_registerName(b"alloc\0".as_ptr() as *const c_char);
            let sel_init = sel_registerName(b"initWithInterfaceOrientations:\0".as_ptr() as *const c_char);
            let raw_prefs = msg0(prefs_cls, sel_alloc);
            let prefs = if !raw_prefs.is_null() {
                msg1_usize(raw_prefs, sel_init, mask)
            } else {
                std::ptr::null_mut()
            };

            let sel_shared = sel_registerName(b"sharedApplication\0".as_ptr() as *const c_char);
            let app = msg0(app_cls, sel_shared);
            if !app.is_null() && !prefs.is_null() {
                let sel_scenes = sel_registerName(b"connectedScenes\0".as_ptr() as *const c_char);
                let scenes_set = msg0(app, sel_scenes);
                if !scenes_set.is_null() {
                    let sel_all = sel_registerName(b"allObjects\0".as_ptr() as *const c_char);
                    let arr = msg0(scenes_set, sel_all);
                    if !arr.is_null() {
                        let sel_count = sel_registerName(b"count\0".as_ptr() as *const c_char);
                        let sel_at = sel_registerName(b"objectAtIndex:\0".as_ptr() as *const c_char);
                        let sel_req = sel_registerName(
                            b"requestGeometryUpdateWithPreferences:errorHandler:\0".as_ptr() as *const c_char,
                        );
                        let sel_responds = sel_registerName(b"respondsToSelector:\0".as_ptr() as *const c_char);
                        let msg_responds: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> bool =
                            std::mem::transmute(objc_msgSend as *const ());
                        let count = msg0_usize(arr, sel_count);
                        for i in 0..count {
                            let scene = msg1_usize(arr, sel_at, i);
                            if !scene.is_null() && msg_responds(scene, sel_responds, sel_req) {
                                msg2_ptr(scene, sel_req, prefs, std::ptr::null_mut());
                            }
                        }
                    }
                }
            }
        }

        // Fallback: UIDevice setValue:forKey:@"orientation" + attemptRotationToDeviceOrientation
        let dev_cls = objc_getClass(b"UIDevice\0".as_ptr() as *const c_char);
        let num_cls = objc_getClass(b"NSNumber\0".as_ptr() as *const c_char);
        let str_cls = objc_getClass(b"NSString\0".as_ptr() as *const c_char);
        let vc_cls = objc_getClass(b"UIViewController\0".as_ptr() as *const c_char);
        if !dev_cls.is_null() && !num_cls.is_null() && !str_cls.is_null() {
            let sel_cur = sel_registerName(b"currentDevice\0".as_ptr() as *const c_char);
            let dev = msg0(dev_cls, sel_cur);
            let sel_num = sel_registerName(b"numberWithInteger:\0".as_ptr() as *const c_char);
            let orient_val: usize = if landscape { 3 } else { 1 };
            let num = msg1_usize(num_cls, sel_num, orient_val);
            let sel_str = sel_registerName(b"stringWithUTF8String:\0".as_ptr() as *const c_char);
            let msg_str: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let key = msg_str(str_cls, sel_str, b"orientation\0".as_ptr() as *const c_char);
            if !dev.is_null() && !num.is_null() && !key.is_null() {
                let sel_set_val = sel_registerName(b"setValue:forKey:\0".as_ptr() as *const c_char);
                msg2_ptr(dev, sel_set_val, num, key);
            }
            if !vc_cls.is_null() {
                let sel_attempt = sel_registerName(b"attemptRotationToDeviceOrientation\0".as_ptr() as *const c_char);
                msg1_void(vc_cls, sel_attempt);
            }
        }
    }
}

/* ───────────────────────── 会话 ───────────────────────── */

#[tauri::command]
pub async fn app_boot(state: State<'_, Api>) -> Result<Value, String> {
    let origin = base();
    Ok(json!({
        "user": state.session.user(&origin),
        "logged_in": state.session.token(&origin).is_some(),
        "base": origin,
        "strict_security": crate::network_policy::strict_security(),
        "cli_relaxed": crate::network_policy::cli_strict_override() == Some(false),
    }))
}

/// 切换严格安全模式（关闭后回退到兼容清洗与网络守卫模式，立即生效并落盘）。
#[tauri::command]
pub async fn security_set(strict: bool) -> Result<bool, String> {
    crate::network_policy::set_strict_security(strict)?;
    crate::net::refresh_client();
    crate::playback_log::record(
        "security.mode_changed",
        json!({"strict": crate::network_policy::strict_security()}),
    );
    Ok(crate::network_policy::strict_security())
}

#[tauri::command]
pub async fn api_login(
    state: State<'_, Api>,
    username: String,
    password: String,
) -> Result<Value, String> {
    let origin = base();
    let data = edge(
        &origin,
        "POST",
        "/api/account/loginByPassword",
        Some(json!({ "username": username, "password": password })),
        None,
    )
    .await?;
    let token = data
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "登录返回缺少 token".to_string())?
        .to_string();
    let user = data.get("user").cloned().unwrap_or(Value::Null);
    if base() != origin {
        return Err("登录期间线路已变化，请重新登录".into());
    }
    state.session.set(&origin, token, user.clone());
    Ok(json!({ "user": user }))
}

#[tauri::command]
pub async fn api_register(
    state: State<'_, Api>,
    username: String,
    password: String,
    email: String,
) -> Result<Value, String> {
    let origin = base();
    let mut body = json!({
        "username": username,
        "password": password,
        "confirm_password": password,
    });
    if !email.trim().is_empty() {
        body["email"] = json!(email);
    }
    let data = edge(
        &origin,
        "POST",
        "/api/account/registerByPassword",
        Some(body),
        None,
    )
    .await?;
    let token = data
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "注册返回缺少 token".to_string())?
        .to_string();
    let user = data.get("user").cloned().unwrap_or(Value::Null);
    if base() != origin {
        return Err("注册期间线路已变化，请重新登录".into());
    }
    state.session.set(&origin, token, user.clone());
    Ok(json!({ "user": user }))
}

#[tauri::command]
pub async fn api_logout(state: State<'_, Api>) -> Result<Value, String> {
    let origin = base();
    let token = state.session.token(&origin);
    let _ = edge(
        &origin,
        "POST",
        "/api/account/logout",
        None,
        token.as_deref(),
    )
    .await;
    state.session.clear();
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn api_me(state: State<'_, Api>) -> Result<Value, String> {
    let origin = base();
    let token = state.session.token(&origin);
    let me = edge(&origin, "GET", "/api/account/me", None, token.as_deref()).await?;
    if base() != origin {
        return Err("读取账号期间线路已变化".into());
    }
    if let Some(token) = state.session.token(&origin) {
        state.session.set(&origin, token, me.clone());
    }
    Ok(me)
}


/* ───────────────────────── missav123（TLS 指纹抓取） ─────────────────────────
 *
 * 这个源没有 API，只能抓 HTML；CF 校验 TLS 指纹，所以抓取走
 * [`crate::missav_http`]（wreq + BoringSSL 复刻 Chrome），解析在 [`crate::missav`]。
 */

/// 抓一页 HTML。路径先过站内白名单，再交给 TLS 通道。
async fn missav_html(path: &str) -> Result<String, String> {
    let safe = crate::missav::sanitize_path(path)
        .ok_or_else(|| "站内路径无效".to_string())?;
    crate::missav_http::get_html(&safe).await
}

/// 列表 / 搜索共用：抓 HTML → 解析成前端分页结构。
async fn missav_list(path: &str, page: u32) -> Result<Value, String> {
    let html = missav_html(path).await?;
    let out = crate::missav::list_response(&html, page);
    if out["items"].as_array().is_some_and(|a| a.is_empty())
        && crate::missav::parse_pages(&html) == 1
        && page > 1
    {
        // 翻到超出范围：明确报错，别让前端以为「还有下一页」
        return Err("已经到最后一页了".into());
    }
    Ok(out)
}

/// 首页：每次重新抓（站点首页内容每次都在变），不做长缓存。
async fn missav_home(page: u32) -> Result<Value, String> {
    missav_list(&crate::missav::page_path(crate::missav::HOME_PATH, page), page).await
}

/// 分类：站点把分类入口写成 `/dmNNN/<lang>/<tail>`，前缀会变，
/// 所以先抓首页解析出真实路径再翻页。
/// 分类页。`cate` 有两种形态：
///
/// - 一级：`release` / `new` / … → 直接是视频列表；
/// - 二级：`actresses/<名称>` / `genres/<名称>` → 具体女优 / 类别的视频列表。
///
/// `/cn/actresses`、`/cn/genres` 本身只是**目录页**（实测 0 张视频卡），
/// 所以二级路径直接由前端拼好传进来，不用再抓一次目录页。
async fn missav_category(cate: &str, page: u32) -> Result<Value, String> {
    // 二级分类：`<目录>/<条目>`，条目已经是 URL 编码的路径段
    if let Some((tail, item)) = cate.split_once('/') {
        let path = crate::missav::directory_path(tail, item)
            .ok_or_else(|| format!("分类路径无效：{cate}"))?;
        return missav_list(&crate::missav::page_path(&path, page), page).await;
    }
    let home = missav_html(crate::missav::HOME_PATH).await?;
    let base = crate::missav::category_path(&home, cate)
        .ok_or_else(|| format!("站点上找不到分类「{cate}」（首页结构可能已变）"))?;
    // 一级目录（actresses / genres）没有视频列表，明确告诉前端去列条目
    if crate::missav::is_directory(cate) {
        let html = missav_html(&base).await?;
        let items: Vec<Value> = crate::missav::parse_directory(&html, cate)
            .into_iter()
            .map(|(id, name)| json!({ "id": format!("{cate}/{id}"), "name": name }))
            .collect();
        return Ok(json!({
            "items": [],
            "pagination": { "page": 1, "pages": 1, "size": 0, "total": 0 },
            "directories": items,
        }));
    }
    missav_list(&crate::missav::page_path(&base, page), page).await
}

/// 详情 → `Detail`；顺带给出播放地址（详情页本身没有 m3u8）。
async fn missav_detail(slug: &str) -> Result<Value, String> {
    let path = crate::missav::detail_path(slug).ok_or_else(|| "视频 id 无效".to_string())?;
    let html = missav_html(&path).await?;
    Ok(crate::missav::parse_detail(&html, slug))
}

/* ───────────────────────── 列表 ───────────────────────── */

#[tauri::command]
pub async fn api_feed(
    state: State<'_, Api>,
    page: u32,
    size: u32,
    pool: Option<String>,
) -> Result<Value, String> {
    // thePorny 的首页是站点的 5 个固定内容池（`home_recent` / `home_hot` / …），
    // 不是全局 feed；`pool` 由前端首页的「最新上传 / 当前热播 / VIP专区 / …」传入。
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        let _ = size;
        return crate::tp::feed(page, pool.as_deref().unwrap_or(DEFAULT_TP_POOL)).await;
    }
    // missav123：站点首页每次都在变，所以每次重新抓
    if crate::lines::current_protocol() == crate::lines::Protocol::Missav {
        let _ = (size, pool);
        return missav_home(page).await;
    }
    state
        .get(&format!("/api/videos?page={page}&size={size}"))
        .await
}

/// thePorny 首页默认内容池（站点 `updateTitleNames()` 的第一项：最新上传）。
const DEFAULT_TP_POOL: &str = "home_recent";

/// 原创频道，返回分页视频卡（结构同 api_feed）。
/// `cate="all"` 走 `/api/videos?is_original=1`；`ai-duanju`/`ai-manju` 走
/// `/api/videos/category/{cate}?is_original=1`。
#[tauri::command]
pub async fn api_original_videos(
    state: State<'_, Api>,
    cate: String,
    page: u32,
    size: u32,
    sort: Option<String>,
) -> Result<Value, String> {
    // thePorny 没有「原创频道」这个维度，退回普通列表，别让它打不存在的接口
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        let _ = (cate, size, &sort);
        return crate::tp::feed(page, DEFAULT_TP_POOL).await;
    }
    let sort = match sort.as_deref() {
        Some(s) if !s.trim().is_empty() => format!("&sort={s}"),
        _ => String::new(),
    };
    let path = if cate == "all" {
        format!("/api/videos?is_original=1&page={page}&size={size}{sort}")
    } else {
        format!("/api/videos/category/{cate}?is_original=1&page={page}&size={size}{sort}")
    };
    state.get(&path).await
}

/* ───────────────────────── 专题 / 标签 ───────────────────────── */

/// 专题列表：`/api/topics` 返回 data.items（标题/封面/简介/收录数）。
#[tauri::command]
pub async fn api_topics(state: State<'_, Api>) -> Result<Value, String> {
    state.get("/api/topics?size=100").await
}

/// 专题详情：`/api/topics/{slug}` 返回 data = { topic, videos, related }。
#[tauri::command]
pub async fn api_topic(state: State<'_, Api>, slug: String) -> Result<Value, String> {
    let encoded: String = url::form_urlencoded::byte_serialize(slug.as_bytes()).collect();
    state.get(&format!("/api/topics/{encoded}")).await
}

/// 标签分组：`/api/tags` 返回 data.categories[]，每个含 tags[]（name/slug/hot_score）。
#[tauri::command]
pub async fn api_tags(state: State<'_, Api>) -> Result<Value, String> {
    state.get("/api/tags").await
}

/// 按标签取视频：后端按中文标签名匹配（网页 /tag/<slug>/ 实际请求 /api/videos/tag/<name>）。
#[tauri::command]
pub async fn api_tag_videos(
    state: State<'_, Api>,
    tag: String,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    let encoded: String = url::form_urlencoded::byte_serialize(tag.as_bytes()).collect();
    state
        .get(&format!("/api/videos/tag/{encoded}?page={page}&size={size}"))
        .await
}

#[tauri::command]
pub async fn api_category(
    state: State<'_, Api>,
    cate: String,
    page: u32,
    size: u32,
    sort: Option<String>,
) -> Result<Value, String> {
    // thePorny 的分类就是列表的 `type` 参数，没有单独的排序维度
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        let _ = (size, &sort);
        return crate::tp::feed(page, &cate).await;
    }
    // missav123：分类是站点路径（release / new / …），分页可以一直往后翻
    if crate::lines::current_protocol() == crate::lines::Protocol::Missav {
        let _ = (size, &sort);
        return missav_category(&cate, page).await;
    }
    let sort = match sort.as_deref() {
        Some(s) if !s.trim().is_empty() => format!("&sort={s}"),
        _ => String::new(),
    };
    state
        .get(&format!(
            "/api/videos/category/{cate}?page={page}&size={size}{sort}"
        ))
        .await
}

#[tauri::command]
pub async fn api_rank(state: State<'_, Api>, kind: String) -> Result<Value, String> {
    let kind = match kind.as_str() {
        "recommend" | "potential" => kind,
        _ => "hot".to_string(),
    };
    state.get(&format!("/api/ranks/{kind}")).await
}

/// 全站搜索：`/api/search?q=...&type=video|post`。
///
/// `type` 省略时后端默认只搜短剧；吃瓜帖必须显式传 `type=post`，
/// 否则搜「吃瓜频道关键词」永远是空结果（issue #34）。
#[tauri::command]
pub async fn api_search(
    state: State<'_, Api>,
    q: String,
    page: u32,
    size: u32,
    kind: Option<String>,
    sort: Option<String>,
    cate: Option<String>,
) -> Result<Value, String> {
    // missav123：搜索是重点（站点支持中文关键词，直接放路径里）
    if crate::lines::current_protocol() == crate::lines::Protocol::Missav {
        let _ = (size, &sort, &cate);
        if kind.as_deref() == Some("post") {
            return Ok(json!({ "items": [], "keyword": q, "pagination": { "page": page, "pages": 0, "size": 0, "total": 0 } }));
        }
        if q.trim().is_empty() {
            return Ok(json!({ "items": [], "keyword": q, "pagination": { "page": page, "pages": 1, "size": 0, "total": 0 } }));
        }
        let path = crate::missav::search_path(&q, page);
        let mut out = missav_list(&path, page).await?;
        out["keyword"] = json!(q);
        return Ok(out);
    }
    // thePorny 只有视频搜索，没有吃瓜帖
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        let _ = size;
        if kind.as_deref() == Some("post") {
            return Ok(json!({ "items": [], "keyword": q, "pagination": { "page": page, "pages": 0, "size": 0, "total": 0 } }));
        }
        // 站点唯一的排序入口：/searchSevenVideos 的 sortBy + filterCategory
        return crate::tp::search_sorted(&q, page, sort.as_deref(), cate.as_deref()).await;
    }
    let encoded: String = url::form_urlencoded::byte_serialize(q.as_bytes()).collect();
    let scope = match kind.as_deref() {
        Some("post") => "&type=post",
        Some("video") => "&type=video",
        _ => "",
    };
    state
        .get(&format!("/api/search?q={encoded}&page={page}&size={size}{scope}"))
        .await
}

/// 热搜榜：`/api/search/hot` 返回 data.items（word/heat）。
#[tauri::command]
pub async fn api_search_hot(state: State<'_, Api>) -> Result<Value, String> {
    state.get("/api/search/hot").await
}

#[tauri::command]
pub async fn api_posts(
    state: State<'_, Api>,
    page: u32,
    size: u32,
    sort: Option<String>,
) -> Result<Value, String> {
    let sort = match sort.as_deref() {
        Some(s) if !s.trim().is_empty() => format!("&sort={s}"),
        _ => String::new(),
    };
    state
        .get(&format!("/api/posts?page={page}&size={size}{sort}"))
        .await
}

#[tauri::command]
pub async fn api_post(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.get(&format!("/api/posts/{id}")).await
}

/// 吃瓜帖视频：`POST /api/posts/{id}/playback` → `data.videos[].url`（mode=1 为明文 m3u8）。
///
/// 帖详情里的 `video_url` / `video_api` 恒为空，视频地址只由这个接口下发；
/// 不调它的话吃瓜页永远只有图文（issue #11）。无视频时接口返回 status=0
/// 「视频不存在或不可播放」，经 `edge()` 转换后就是 Err，前端按「无视频」处理。
#[tauri::command]
pub async fn api_post_playback(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state
        .post(&format!("/api/posts/{id}/playback"), Some(json!({})))
        .await
}

/* ───────────────────────── 详情 / 播放 ───────────────────────── */

#[tauri::command]
pub async fn api_video(state: State<'_, Api>, id: String) -> Result<Value, String> {
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        return crate::tp::detail(&id).await;
    }
    if crate::lines::current_protocol() == crate::lines::Protocol::Missav {
        return missav_detail(&id).await;
    }
    let numeric: i64 = id.parse().map_err(|_| "视频 id 无效".to_string())?;
    state.get(&format!("/api/videos/{numeric}")).await
}

fn non_empty(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null() && x.as_str().is_some_and(|s| !s.trim().is_empty()))
}

/// 把新接口返回的 streams.main / streams.hevc 回填到 video_url / video_url_hevc，
/// 前端只认 video_url，旧字段缺失时也兼容。
fn normalize_play_info(info: &mut Value) {
    let Some(obj) = info.as_object_mut() else { return };
    for (field, key) in [("video_url", "main"), ("video_url_hevc", "hevc")] {
        let url = obj
            .get("streams")
            .and_then(|st| st.get(key))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        if let Some(url) = url {
            if non_empty(obj.get(field)).is_none() {
                obj.insert(field.into(), json!(url));
            }
        }
    }
}

fn has_play_url(info: &Value) -> bool {
    info.get("video_url")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty())
}

#[tauri::command]
pub async fn api_play(state: State<'_, Api>, id: String, ep: u32) -> Result<Value, String> {
    // missav123 单片：播放地址由详情页的雪碧图 uuid 推出
    if crate::lines::current_protocol() == crate::lines::Protocol::Missav {
        let _ = ep;
        let d = missav_detail(&id).await?;
        let url = d["video_url"].as_str().unwrap_or_default().to_string();
        if url.is_empty() {
            return Err("这个视频没有可播放的地址（站点可能已下架）".into());
        }
        return Ok(json!({
            "id": id,
            "episode": 1,
            "title": d["title"].clone(),
            "video_url": url,
            "streams": { "main": url },
            "m3u8s": d["m3u8s"].clone(),
        }));
    }
    // thePorny 单片：没有「集」，详情里直接给 m3u8
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        return crate::tp::play(&id, ep).await;
    }
    let numeric: i64 = id.parse().map_err(|_| "视频 id 无效".to_string())?;
    play_hg(state, numeric, ep).await
}

/// 黄果 AI 的播放：新接口优先，失败退回旧接口。
async fn play_hg(state: State<'_, Api>, id: i64, ep: u32) -> Result<Value, String> {
    // 优先走新接口；失败或没有可用地址时退回旧接口，两者都不行就返回新接口的结果/错误。
    let primary = state
        .post(
            &format!("/api/videos/{id}/episodes/{ep}/playback"),
            Some(json!({})),
        )
        .await
        .map(|mut info| {
            normalize_play_info(&mut info);
            info
        });
    if let Ok(info) = &primary {
        if has_play_url(info) {
            return primary;
        }
    }
    match state
        .get(&format!("/api/videos/{id}/play?ep={ep}&page_texts=0"))
        .await
    {
        Ok(mut legacy) => {
            normalize_play_info(&mut legacy);
            if has_play_url(&legacy) || primary.is_err() {
                Ok(legacy)
            } else {
                primary
            }
        }
        Err(_) => primary,
    }
}

/* ───────────────────────── 评论 / 互动 ───────────────────────── */

#[tauri::command]
pub async fn api_comments(
    state: State<'_, Api>,
    id: String,
    ep: u32,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        return Ok(json!({
            "ep": ep, "items": [],
            "pagination": { "page": page, "pages": 0, "size": 0, "total": 0 },
        }));
    }
    let numeric: i64 = id.parse().map_err(|_| "视频 id 无效".to_string())?;
    state
        .get(&format!(
            "/api/videos/{numeric}/comments?ep={ep}&page={page}&size={size}"
        ))
        .await
}

#[tauri::command]
pub async fn api_comment_send(
    state: State<'_, Api>,
    id: String,
    ep: u32,
    text: String,
    reply_id: Option<i64>,
) -> Result<Value, String> {
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        return Err("该视频源不支持评论".into());
    }
    let numeric: i64 = id.parse().map_err(|_| "视频 id 无效".to_string())?;
    let mut body = json!({ "text": text });
    let path = match reply_id {
        Some(rid) if rid > 0 => {
            body["reply_id"] = json!(rid);
            format!("/api/videos/{numeric}/comments")
        }
        _ => format!("/api/videos/{numeric}/comments?ep={ep}"),
    };
    state.authed("POST", &path, Some(body)).await
}

#[tauri::command]
pub async fn api_like(state: State<'_, Api>, id: String, ep: u32, on: bool) -> Result<Value, String> {
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        return Err("该视频源不支持点赞".into());
    }
    let numeric: i64 = id.parse().map_err(|_| "视频 id 无效".to_string())?;
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/videos/{numeric}/like?ep={ep}"), None)
        .await
}

#[tauri::command]
pub async fn api_collect(state: State<'_, Api>, id: String, on: bool) -> Result<Value, String> {
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        return Err("该视频源不支持收藏".into());
    }
    let numeric: i64 = id.parse().map_err(|_| "视频 id 无效".to_string())?;
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/videos/{numeric}/collect"), None)
        .await
}

#[tauri::command]
pub async fn api_follow(state: State<'_, Api>, uid: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/users/{uid}/follow"), None)
        .await
}

/* ───────────────────────── 联网自检（手动运行） ───────────────────────── */

#[cfg(test)]
mod live_tests {
    //! 端到端联网自检：走的是**真实 git 上的上游接口**，只在手动 `--ignored` 时跑。
    //!
    //! 目的：改动 api 层（尤其是 id 类型、协议分发）之后，能用一条命令确认
    //! 「列表 → 详情 → 播放地址」这条链在真实服务端上仍然成立。
    //!
    //! ```text
    //! cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored live_hg
    //! ```

    use super::*;

    /// 分类页 + 缩略图：拉一页分类，再把前几张封面走 media::load_image 解密。
    ///
    /// 「分类里看不到缩略图」这类反馈，八成是封面链路（鉴权 URL / AES 解密）断了，
    /// 而不是列表本身。这个用例把列表与封面一起验。
    #[tokio::test]
    #[ignore = "联网测试：请求真实上游，手动用 --ignored 运行"]
    async fn live_hg_category_and_covers() {
        let base = crate::net::DEFAULT_BASE;
        let page = crate::net::edge(
            base,
            "GET",
            "/api/videos/category/ai-duanju?page=1&size=8",
            None,
            None,
        )
        .await
        .expect("分类接口");
        let items = page.get("items").and_then(Value::as_array).expect("items");
        println!("分类返回 {} 条", items.len());
        assert!(!items.is_empty(), "分类不应为空");

        let total = page
            .get("pagination")
            .and_then(|p| p.get("total"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        println!("pagination.total = {total}");

        let mut ok = 0;
        for it in items.iter().take(20) {
            let cover = it.get("cover").and_then(Value::as_str).unwrap_or("");
            assert!(!cover.is_empty(), "条目必须带 cover");
            match crate::media::load_image(cover).await {
                Ok((kind, bytes)) => {
                    println!("封面 {} → {} / {} 字节", kind, bytes.len(), "");
                    assert!(kind.starts_with("image/"), "必须解出真实图片类型，实际 {kind}");
                    assert!(bytes.len() > 1000, "封面不应过小");
                    ok += 1;
                }
                Err(e) => panic!("封面取不到：{e}"),
            }
        }
        assert_eq!(ok, items.iter().take(20).count(), "整页封面都要成功");
    }

    /// 并发取封面：模拟列表页一屏几十张同时请求。
    ///
    /// 这是「分类里只显示一部分缩略图」的复现用例——串行取图一直都能过，
    /// 真正会挂的是并发。这里 30 张并发，要求全部成功。
    #[tokio::test]
    #[ignore = "联网测试：请求真实上游，手动用 --ignored 运行"]
    async fn live_hg_covers_concurrent() {
        let base = crate::net::DEFAULT_BASE;
        let page = crate::net::edge(
            base,
            "GET",
            "/api/videos?page=1&size=30",
            None,
            None,
        )
        .await
        .expect("列表接口");
        let items = page.get("items").and_then(Value::as_array).expect("items");
        let covers: Vec<String> = items
            .iter()
            .filter_map(|it| it.get("cover").and_then(Value::as_str))
            .filter(|c| !c.is_empty())
            .map(str::to_string)
            .collect();
        println!("并发取 {} 张封面", covers.len());
        assert!(covers.len() >= 20, "至少 20 条带封面");

        let started = std::time::Instant::now();
        let mut handles = Vec::new();
        for c in covers.clone() {
            handles.push(tokio::spawn(async move {
                crate::media::load_image(&c).await.map(|(k, b)| (k, b.len()))
            }));
        }
        let mut ok = 0;
        let mut bad = Vec::new();
        for (i, h) in handles.into_iter().enumerate() {
            match h.await {
                Ok(Ok((kind, len))) => {
                    assert!(kind.starts_with("image/"), "第 {i} 张不是图片：{kind}");
                    assert!(len > 1000, "第 {i} 张过小：{len}");
                    ok += 1;
                }
                Ok(Err(e)) => bad.push(format!("#{i}: {e}")),
                Err(e) => bad.push(format!("#{i}: join {e}")),
            }
        }
        println!(
            "成功 {ok}/{}，耗时 {:?}",
            covers.len(),
            started.elapsed()
        );
        assert!(bad.is_empty(), "并发取图失败：{bad:?}");
    }

    /// 回归「分类里只显示一部分缩略图」：新上传的封面在原图床上是空对象。
    ///
    /// 用最新一页分类（刚发布的条目最集中）逐张取封面，要求**全部**成功。
    /// 修复前这一页会稳定缺几张（HTTP 200 + Content-Length: 0），修复后靠候选源补齐。
    #[tokio::test]
    #[ignore = "联网测试：请求真实上游，手动用 --ignored 运行"]
    async fn live_hg_fresh_covers_all_resolve() {
        let base = crate::net::DEFAULT_BASE;
        let mut checked = 0;
        let mut recovered = 0;
        for cate in ["ai-duanju", "ai-manju"] {
            let page = crate::net::edge(
                base,
                "GET",
                &format!("/api/videos/category/{cate}?page=1&size=20&sort=latest"),
                None,
                None,
            )
            .await
            .expect("分类接口");
            let items = page.get("items").and_then(Value::as_array).expect("items");
            assert!(!items.is_empty(), "{cate} 不应为空");
            for it in items {
                let cover = it.get("cover").and_then(Value::as_str).unwrap_or("");
                if cover.is_empty() {
                    continue;
                }
                // 先看原图自己能不能取到，用来统计有多少张是靠候选源救回来的
                let raw_ok = crate::net::fetch_bytes(cover)
                    .await
                    .map(|(_, b)| !b.is_empty())
                    .unwrap_or(false);
                match crate::media::load_image(cover).await {
                    Ok((kind, bytes)) => {
                        assert!(kind.starts_with("image/"), "{cate} 封面类型异常：{kind}");
                        assert!(bytes.len() > 1000, "{cate} 封面过小：{}", bytes.len());
                        checked += 1;
                        if !raw_ok {
                            recovered += 1;
                        }
                    }
                    Err(e) => panic!("{cate} 封面取不到（{}）：{e}", &cover[..cover.len().min(80)]),
                }
            }
        }
        println!("{checked} 张封面全部成功，其中 {recovered} 张由候选源救回");
        assert!(checked >= 30, "至少覆盖 30 张封面，实际 {checked}");
    }

    /// 黄果 AI：feed → detail → playback，并确认拿到的 m3u8 真的能下载。
    #[tokio::test]
    #[ignore = "联网测试：请求真实上游，手动用 --ignored 运行"]
    async fn live_hg_feed_detail_play() {
        let base = crate::net::DEFAULT_BASE;

        // 1) 列表：拿一个真实 id（服务端返回数字，命令层签名是 String）
        let feed = crate::net::edge(base, "GET", "/api/videos?page=1&size=1", None, None)
            .await
            .expect("列表接口");
        let items = feed.get("items").and_then(Value::as_array).expect("items");
        let first = items.first().expect("至少一条");
        let id = first.get("id").expect("id 字段");
        println!("feed 第一条 id = {id}（类型：{}）", if id.is_number() { "数字" } else { "字符串" });

        // 2) 详情
        let numeric = id.as_i64().expect("黄果 AI 的 id 是数字");
        let detail = crate::net::edge(base, "GET", &format!("/api/videos/{numeric}"), None, None)
            .await
            .expect("详情接口");
        println!("详情标题 = {}", detail.get("title").and_then(Value::as_str).unwrap_or("?"));

        // 3) 播放：新接口优先，缺失时退回旧接口（与 api_play 的 play_hg 同一逻辑）
        let mut info = crate::net::edge(
            base,
            "POST",
            &format!("/api/videos/{numeric}/episodes/1/playback"),
            Some(json!({})),
            None,
        )
        .await
        .expect("播放接口");
        normalize_play_info(&mut info);
        if !has_play_url(&info) {
            let mut legacy = crate::net::edge(
                base,
                "GET",
                &format!("/api/videos/{numeric}/play?ep=1&page_texts=0"),
                None,
                None,
            )
            .await
            .expect("旧播放接口");
            normalize_play_info(&mut legacy);
            info = legacy;
        }
        let url = info
            .get("video_url")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .expect("必须拿到播放地址");
        println!("播放地址 = {}", &url[..url.len().min(80)]);

        // 4) 真下载一次播放列表，确认不是死链
        let (ctype, bytes) = crate::net::fetch_bytes(url).await.expect("取播放列表");
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(16)]).to_string();
        println!(
            "播放列表 {} 字节，Content-Type={:?}，开头={:?}",
            bytes.len(),
            ctype,
            head.trim()
        );
        assert!(
            head.starts_with("#EXTM3U"),
            "取到的应当是 HLS 播放列表，实际开头：{head:?}"
        );
    }
}

/* ───────────────────────── 本地缓存 ───────────────────────── */

#[tauri::command]
pub async fn cache_clear() -> Result<(), String> {
    crate::media::clear_caches();
    Ok(())
}

/* ───────────────────────── 吃瓜帖子互动 ───────────────────────── */

#[tauri::command]
pub async fn api_post_like(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/posts/{id}/like"), None)
        .await
}

#[tauri::command]
pub async fn api_post_collect(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/posts/{id}/collect"), None)
        .await
}

#[tauri::command]
pub async fn api_post_comments(
    state: State<'_, Api>,
    id: i64,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    state
        .get(&format!("/api/posts/{id}/comments?page={page}&size={size}"))
        .await
}

/// 吃瓜分类：`/api/site/categories/post` 返回 data.items（name/route）。
#[tauri::command]
pub async fn api_post_categories(state: State<'_, Api>) -> Result<Value, String> {
    state.get("/api/site/categories/post").await
}

/// 按分类取吃瓜帖：`/api/posts/category/{route}`；`sort=latest` 走最新排序。
#[tauri::command]
pub async fn api_post_category(
    state: State<'_, Api>,
    route: String,
    page: u32,
    size: u32,
    sort: Option<String>,
) -> Result<Value, String> {
    let encoded: String = url::form_urlencoded::byte_serialize(route.as_bytes()).collect();
    let sort = match sort.as_deref() {
        Some(s) if !s.trim().is_empty() => format!("&sort={s}"),
        _ => String::new(),
    };
    state
        .get(&format!(
            "/api/posts/category/{encoded}?page={page}&size={size}{sort}"
        ))
        .await
}

/// 当前线路的协议标识与分类清单。
///
/// 前端据此决定首页/分类页怎么渲染：
/// - `hg`：分类写死在前端（AI 短剧 / 漫剧 / 原创）
/// - `theporny`：分类由后端给（站点自己的 `cvideoCategories`），单片视频
#[tauri::command]
pub async fn api_protocol() -> Result<Value, String> {
    let protocol = crate::lines::current_protocol();
    Ok(json!({
        "protocol": protocol.id(),
        "base": crate::net::base(),
        "categories": match protocol {
            crate::lines::Protocol::ThePorny => crate::tp::categories(),
            crate::lines::Protocol::Missav => json!(crate::missav::CATEGORIES
                .iter()
                .map(|(id, name, _)| json!({ "id": id, "name": name }))
                .collect::<Vec<_>>()),
            crate::lines::Protocol::Hg => json!([]),
        },
    }))
}

/// 相关推荐：`/api/videos/{id}/related` 返回 data.items。
#[tauri::command]
pub async fn api_related(
    state: State<'_, Api>,
    id: String,
) -> Result<Value, String> {
    if crate::lines::current_protocol() == crate::lines::Protocol::ThePorny {
        return crate::tp::related(&id).await;
    }
    // missav123 没有「相关」接口：用编号前缀（`siro-5778` → `siro`）搜同系列，
    // 与站点自己的做法一致（番号前缀就是系列）。
    if crate::lines::current_protocol() == crate::lines::Protocol::Missav {
        let series = id.split('-').next().unwrap_or("").to_string();
        if series.is_empty() || series.len() > 12 {
            return Ok(json!({ "items": [] }));
        }
        let path = crate::missav::search_path(&series, 1);
        let Ok(html) = missav_html(&path).await else {
            // 相关推荐是锦上添花，抓不到就当没有，不要影响播放页
            return Ok(json!({ "items": [] }));
        };
        let items: Vec<Value> = crate::missav::parse_list(&html)
            .into_iter()
            .filter(|c| c.get("id").and_then(Value::as_str) != Some(id.as_str()))
            .take(12)
            .collect();
        return Ok(json!({ "items": items }));
    }
    let numeric: i64 = id.parse().map_err(|_| "视频 id 无效".to_string())?;
    state
        .get(&format!("/api/videos/{numeric}/related"))
        .await
}

/// 关注流：`/api/videos/following`（需登录）。
#[tauri::command]
pub async fn api_following(
    state: State<'_, Api>,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    state
        .authed("GET", &format!("/api/videos/following?page={page}&size={size}"), None)
        .await
}

/// 用户主页：`/api/users/{id}`。
#[tauri::command]
pub async fn api_user(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.get(&format!("/api/users/{id}")).await
}

/// 用户统计：`/api/users/{id}/stats`。
#[tauri::command]
pub async fn api_user_stats(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.get(&format!("/api/users/{id}/stats")).await
}

/// 用户作品：`/api/videos/user/{id}`。
#[tauri::command]
pub async fn api_user_videos(
    state: State<'_, Api>,
    id: i64,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    state
        .get(&format!("/api/videos/user/{id}?page={page}&size={size}"))
        .await
}
#[cfg(test)]
mod tests {
    use super::{is_newer, version_in};
    use serde_json::Value;

    #[test]
    fn frontend_cannot_bypass_url_policy_with_opener_commands() {
        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        for permission in capability["permissions"].as_array().unwrap() {
            let name = permission
                .as_str()
                .or_else(|| permission["identifier"].as_str())
                .unwrap();
            assert!(
                !name.starts_with("opener:"),
                "frontend opener command exposed: {name}"
            );
        }
    }

    #[test]
    fn external_links_are_urls_not_shell_commands() {
        for raw in [
            "https://example.com/|calc.exe",
            "https://example.com/?a=1&b=2",
            "https://example.com/%25PATH%25",
            "https://example.com/%VAR%",
        ] {
            assert!(crate::network_policy::parse_target(raw).is_ok());
        }
        for raw in [
            "file:///etc/passwd",
            "mailto:user@example.com",
            "tel:123",
            "data:text/html,test",
            "javascript:alert(1)",
            "https://example.com/\0cmd",
            "https://user:password@example.com/",
        ] {
            assert!(crate::network_policy::parse_target(raw).is_err());
        }
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("v1.0.2", "1.0.1"));
        assert!(is_newer("v1.1", "1.0.9"));
        assert!(is_newer("1.0.10", "1.0.9"));
        assert!(!is_newer("v1.0.1", "1.0.1"));
        assert!(!is_newer("v0.9.9", "1.0.1"));
        assert!(!is_newer("", "1.0.1"));
    }
    /// tag 不是纯版本号：`hgfix-1.2.1-r5` 整串拿去比会从第一位判负（`hgfix-1` 解析成 0），
    /// 结果就是「永远没有新版本」。所以先抠出 `x.y.z` 再比。
    #[test]
    fn reads_version_out_of_tag() {
        assert_eq!(version_in("hgfix-1.2.1-r5"), "1.2.1");
        assert_eq!(version_in("v1.2.0"), "1.2.0");
        assert_eq!(version_in("HGhubX 1.2.1+hg.1"), "1.2.1");
        assert_eq!(version_in("release-notes"), "");
        assert!(is_newer(&version_in("hgfix-1.2.2-r6"), "1.2.1+hg.1"));
        assert!(is_newer(&version_in("hgfix-1.10.0-r9"), "1.9.9+hg.1"));
        assert!(!is_newer(&version_in("hgfix-1.2.1-r5"), "1.2.1+hg.1"));
    }
}
