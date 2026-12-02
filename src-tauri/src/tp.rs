//! thePorny 协议适配层：`POST /js` 信封 + AES-256-CBC 解密。
//!
//! 站点是 Angular SPA，所有业务数据走同一个通道：
//!
//! ```text
//! POST https://v2.<mirror>/js
//! { "app": "theporny.com", "isStandalone": false, "theLink": "novaluenull",
//!   "uuid": "U2026...", "url": "/sevenVideos/<id>", "version": "260901",
//!   "deviceInfo": {}, ...业务字段 }
//! ```
//!
//! 响应统一包成 `{ "r": "<base64>" }`，`r` 是 CryptoJS 的默认信封：
//! **AES-256-CBC + OpenSSL `Salted__` 头 + EVP_BytesToKey(MD5, 1 轮)**，
//! 口令硬编码在前端 `main.<hash>.js` 里（见 [`PASS`]）。
//!
//! 与内置主站（黄果 AI）的差异：
//!
//! | | 黄果 AI | thePorny |
//! |---|---|---|
//! | 通道 | `GET/POST /api/*` | `POST /js`（路径放在请求体里） |
//! | 信封 | `{status:1,data:...}` | `{r:"<base64>"}` |
//! | 视频 id | 数字 | 字符串（`65f0...` / `vId`） |
//! | 播放地址 | 每集一个 `video_url` | 详情里直接给整条 `m3u8s` 数组 |
//! | 分页 | `pagination.pages` | 无，按页累加 |

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use base64::Engine;
use serde_json::{json, Value};
use once_cell::sync::Lazy;
use std::path::PathBuf;
use std::sync::RwLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

/// CryptoJS 口令（`Worker.decrypt` 里的字面量）。
pub const PASS: &str = "xxx";

/// 站点前端版本号（`ce.m.version`）。站点重建后可能变，变了只影响埋点，不影响取数。
pub const VERSION: &str = "260901";

/// 默认站点地址。业务通道走 `v2.*` 镜像，站点本身只提供 SPA 外壳。
pub const DEFAULT_APP: &str = "theporny.com";

/// 业务通道镜像（`ce.m.httpNames`，前端按延迟择优；这里按顺序回退）。
pub const API_HOSTS: [&str; 7] = [
    "https://v2.cdn199.com",
    "https://v2.kekecdn.net",
    "https://v2.luchu.org",
    "https://v2.madou.ws",
    "https://v2.papapa.biz",
    "https://v2.xiaoshuo.info",
    "https://v2.xiaoshuo.la",
];

/// 单次业务请求超时。
const TIMEOUT: Duration = Duration::from_secs(12);

/* ───────────────────────── 解密 ───────────────────────── */

fn md5(bytes: &[u8]) -> [u8; 16] {
    use md5::{Digest, Md5};
    let mut hasher = Md5::new();
    hasher.update(bytes);
    let out = hasher.finalize();
    let mut key = [0u8; 16];
    key.copy_from_slice(&out);
    key
}

/// OpenSSL `EVP_BytesToKey`（MD5，1 轮，无 salt 迭代）——CryptoJS 的默认 KDF。
fn evp_bytes_to_key(pass: &[u8], salt: &[u8], key_len: usize, iv_len: usize) -> (Vec<u8>, Vec<u8>) {
    let mut out: Vec<u8> = Vec::with_capacity(key_len + iv_len);
    let mut prev: Vec<u8> = Vec::new();
    while out.len() < key_len + iv_len {
        let mut buf = Vec::with_capacity(prev.len() + pass.len() + salt.len());
        buf.extend_from_slice(&prev);
        buf.extend_from_slice(pass);
        buf.extend_from_slice(salt);
        prev = md5(&buf).to_vec();
        out.extend_from_slice(&prev);
    }
    (out[..key_len].to_vec(), out[key_len..key_len + iv_len].to_vec())
}

/// 解一个 `Salted__` 信封。输入是 base64 文本（`{r:"..."}` 里的 `r`）。
pub fn decrypt_envelope(b64: &str) -> Result<Value, String> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("信封不是合法 base64：{e}"))?;
    if raw.len() < 32 {
        return Err("信封长度不足".into());
    }
    if &raw[..8] != b"Salted__" {
        return Err("信封缺少 OpenSSL Salted__ 头".into());
    }
    let salt = &raw[8..16];
    let ct = &raw[16..];
    let (key, iv) = evp_bytes_to_key(PASS.as_bytes(), salt, 32, 16);
    let plain = Aes256CbcDec::new(key.as_slice().into(), iv.as_slice().into())
        .decrypt_padded_vec_mut::<Pkcs7>(ct)
        .map_err(|_| "AES 解密失败（口令或填充不符）".to_string())?;
    serde_json::from_slice(&plain).map_err(|e| format!("解密结果不是 JSON：{e}"))
}

/// 解一整条响应：`{r:"..."}` 解成 JSON；已是明文 JSON 的原样返回。
pub fn decode_body(text: &str) -> Result<Value, String> {
    let outer: Value = serde_json::from_str(text).map_err(|e| {
        format!(
            "响应不是 JSON：{e}: {}",
            text.chars().take(120).collect::<String>()
        )
    })?;
    match outer.get("r").and_then(Value::as_str) {
        Some(r) => decrypt_envelope(r),
        None => Ok(outer),
    }
}

/* ───────────────────────── 请求 ───────────────────────── */

/// 设备号文件（与 line.json 同目录）。
static UUID_FILE: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
/// 进程内缓存的设备号。首次取用时生成并落盘，之后永远复用同一个。
static UUID: Lazy<RwLock<Option<String>>> = Lazy::new(|| RwLock::new(None));

/// 生成一个站点格式的设备号：`U` + `YYYYMMDDHHMMSS` + 4 位随机数。
fn mint_uuid() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (y, m, d) = civil_from_days(days as i64);
    // 用纳秒低位当随机源，避免再引一个 rand 依赖
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let n = 1000 + (nanos % 9000);
    format!(
        "U{:04}{:02}{:02}{:02}{:02}{:02}{:04}",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        n
    )
}

fn uuid_file_path() -> Option<PathBuf> {
    UUID_FILE.read().ok().and_then(|p| p.clone())
}

/// 绑定设备号存储目录（与线路文件同目录，在 `net::bind_base` 之后调用）。
pub fn bind_uuid(dir: &std::path::Path) {
    let path = dir.join("device.json");
    let restored = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("uuid").and_then(Value::as_str).map(str::to_string))
        .filter(|u| u.starts_with("U20") && u.len() >= 16);
    if let Ok(mut cur) = UUID.write() {
        *cur = restored;
    }
    if let Ok(mut f) = UUID_FILE.write() {
        *f = Some(path);
    }
}

/// 当前设备号：**全进程固定一个**，首次调用时生成并落盘。
///
/// 站点自己就是这么做的（`tryToVerifyOrAddUuid` 写 `localStorage.uu1d` 一次，
/// 之后 `buildJsRequest` 每次从 localStorage 读同一个值）。之前我们每次请求都换
/// 新设备号，站点风控会把它看成「同一 IP 上大量陌生设备」，跑一会儿就开始拒绝，
/// 表现正是「用一阵子就连不上，换个网（换 IP）又好了」。
fn device_uuid() -> String {
    // 快路径：绝大多数请求直接命中缓存
    if let Some(u) = UUID.read().ok().and_then(|u| u.clone()) {
        return u;
    }
    // 慢路径：**先拿写锁再判空**。先读后写会在并发下各生成一个新号
    // （测试 `device_uuid_is_stable_across_requests` 就是这么抓到的）。
    let mut slot = match UUID.write() {
        Ok(s) => s,
        // 锁中毒也不能让请求发不出去：退回一个临时值，绝不 panic
        Err(_) => return mint_uuid(),
    };
    if let Some(u) = slot.as_ref() {
        return u.clone();
    }
    let minted = mint_uuid();
    if let Some(path) = uuid_file_path() {
        let tmp = path.with_extension("json.tmp");
        // 落盘失败不影响本次请求，下次启动会重新生成一个
        if std::fs::write(&tmp, json!({ "v": 1, "uuid": minted }).to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
    *slot = Some(minted.clone());
    minted
}

/// 天数（1970-01-01 起）→ 公历年月日。Howard Hinnant 的 `civil_from_days`。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 拼一个 `/js` 请求体。`path` 是业务路径（前端叫 `url`），`extra` 是业务字段。
pub fn build_body(app: &str, path: &str, extra: Value) -> Value {
    let mut body = json!({
        "deviceInfo": {},
        "app": app,
        "isStandalone": false,
        "theLink": "novaluenull",
        "uuid": device_uuid(),
        "url": path,
        "version": VERSION,
    });
    if let (Some(dst), Some(src)) = (body.as_object_mut(), extra.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    body
}

/// 业务请求结果：解出来的 JSON + 耗时（命中的镜像写进 playback_log）。
#[derive(Debug)]
pub struct Reply {
    pub data: Value,
    pub ms: u64,
}

/// 上一次成功的镜像。后续请求优先复用它。
///
/// 站点自己也这么干：`buildJsRequest` 按 localStorage 里的 `latency_*` 挑最快的一条，
/// 之后一直用。我们之前**每个请求都从第一条镜像重新开始**，一旦第一条不通就要
/// 7 条镜像 × 3 种解析 = 21 次失败尝试才轮到能用的那条，这些失败同样计入站点风控，
/// 越用越容易被封——这也是「用一阵子就断」的放大器。
static STICKY_HOST: Lazy<RwLock<Option<String>>> = Lazy::new(|| RwLock::new(None));

/// 按「上次成功的那条优先」排序镜像。
fn host_order() -> Vec<&'static str> {
    let sticky = STICKY_HOST.read().ok().and_then(|h| h.clone());
    let mut hosts: Vec<&'static str> = API_HOSTS.to_vec();
    if let Some(s) = sticky {
        if let Some(pos) = hosts.iter().position(|h| *h == s) {
            hosts.swap(0, pos);
        }
    }
    hosts
}

/// 被站点 WAF 拦（403 blocked）后的冷却截止时间。
///
/// 站点把 403 blocked 视为「这个 IP 可疑」，而且站点自己会往 `/banned` 再报一次。
/// 我们如果在冷却期内继续猛打，只会把封禁时间越拖越长——用户看到的正是
/// 「用一阵子就断」。所以命中 blocked 后先静默一段时间，直接返回明确错误，
/// 不再发任何请求。
static BLOCKED_UNTIL: Lazy<RwLock<Option<Instant>>> = Lazy::new(|| RwLock::new(None));

/// 403 blocked 后的冷却时长。
const BLOCKED_COOLDOWN: Duration = Duration::from_secs(90);

fn blocked_remaining() -> Option<Duration> {
    let until = BLOCKED_UNTIL.read().ok().and_then(|u| *u)?;
    let now = Instant::now();
    if until > now {
        Some(until - now)
    } else {
        None
    }
}

fn mark_blocked() {
    if let Ok(mut cur) = BLOCKED_UNTIL.write() {
        *cur = Some(Instant::now() + BLOCKED_COOLDOWN);
    }
}

fn clear_blocked() {
    if let Ok(mut cur) = BLOCKED_UNTIL.write() {
        *cur = None;
    }
}

/// 上次成功的解析模式。默认 Pinned（抗污染），失败过就记住能用的那条。
static STICKY_DNS: Lazy<RwLock<Option<u8>>> = Lazy::new(|| RwLock::new(None));

fn mode_index(mode: crate::net::DnsMode) -> u8 {
    match mode {
        crate::net::DnsMode::Pinned => 0,
        crate::net::DnsMode::PublicDns => 1,
        crate::net::DnsMode::System => 2,
    }
}

fn index_mode(i: u8) -> crate::net::DnsMode {
    match i {
        1 => crate::net::DnsMode::PublicDns,
        2 => crate::net::DnsMode::System,
        _ => crate::net::DnsMode::Pinned,
    }
}

/// 解析模式按「上次成功的优先」排序。
fn dns_mode_order() -> [crate::net::DnsMode; 3] {
    let sticky = STICKY_DNS.read().ok().and_then(|m| *m).unwrap_or(0);
    let mut order = [0u8, 1, 2];
    if let Some(pos) = order.iter().position(|i| *i == sticky) {
        order.swap(0, pos);
    }
    [index_mode(order[0]), index_mode(order[1]), index_mode(order[2])]
}

/// 记住一条可用解析模式。
fn remember_dns_mode(mode: crate::net::DnsMode) {
    let idx = mode_index(mode);
    if let Ok(mut cur) = STICKY_DNS.write() {
        *cur = Some(idx);
    }
}

/// 记住一条可用镜像。
fn remember_host(host: &'static str) {
    if let Ok(mut cur) = STICKY_HOST.write() {
        *cur = Some(host.to_string());
    }
}

/// 发一次 `/js`。按 [`host_order`]（上次成功的优先）回退；全部失败时返回最有信息量的错误。
///
/// 这里的 403 有两种含义，前端要能区分：
/// - `{"blocked":true}` → 出口 IP 被站点 WAF 拦，换镜像也没用，属于**环境**问题；
/// - 其它 403 → 单条镜像的鉴权/风控，换镜像可能成功。
pub async fn post_js(app: &str, path: &str, extra: Value) -> Result<Reply, String> {
    // 冷却期内不再发任何请求：越打封得越久
    if let Some(left) = blocked_remaining() {
        return Err(format!(
            "当前网络出口被站点临时限制，请 {} 秒后再试（或更换网络）",
            left.as_secs().max(1)
        ));
    }
    let body = build_body(app, path, extra);
    let mut last_err = String::from("所有镜像都不可用");
    let mut blocked = 0usize;
    let mut detail: Vec<String> = Vec::new();

    for host in host_order() {
        let started = Instant::now();
        let url = format!("{host}/js");
        let payload = body.clone();
        let referer = format!("https://{app}/");
        let origin = format!("https://{app}");
        // 三条解析路径依次尝试，覆盖三种常见故障：
        //   1. Pinned     —— 默认：固定解析、可校验 IP，抗 DNS 污染
        //   2. PublicDns  —— 系统 DNS 被污染/失败时，用内置 DoH 重新解析
        //   3. System     —— 代理软件工作在 TUN/透明模式时，固定 IP 会绕过隧道而连不上
        //
        // 顺序按「上次成功的模式优先」：否则每次请求都先吃一轮必然失败的解析，
        // 失败请求同样计入站点风控，越用越容易被封。
        let mut res = Err(String::new());
        let mut mode_used = None;
        for mode in dns_mode_order() {
            res = crate::net::post_json_mode(
                &url,
                payload.clone(),
                TIMEOUT,
                Some("application/json"),
                Some(&referer),
                Some(&origin),
                Some("Bearer null"),
                mode,
            )
            .await;
            if res.is_ok() {
                mode_used = Some(mode);
                break;
            }
        }
        if let Some(mode) = mode_used {
            remember_dns_mode(mode);
        }
        match res {
            Ok((status, text)) => {
                if status == 403 {
                    if text.contains("\"blocked\"") {
                        blocked += 1;
                        // 同一出口 IP，换镜像也一样被拦：记冷却并立刻停止重试
                        mark_blocked();
                        last_err = format!(
                            "当前网络出口被站点拦截（HTTP 403 blocked），已暂停 {} 秒，请更换网络或稍后再试",
                            BLOCKED_COOLDOWN.as_secs()
                        );
                        detail.push(format!("{host} → blocked"));
                        break;
                    } else {
                        last_err = format!("镜像 {host} 拒绝访问（HTTP 403）");
                    }
                    detail.push(format!("{host} → {last_err}"));
                    continue;
                }
                if !(200..300).contains(&status) {
                    last_err = format!("镜像 {host} 返回 HTTP {status}");
                    detail.push(last_err.clone());
                    continue;
                }
                match decode_body(&text) {
                    Ok(data) => {
                        remember_host(host);
                        clear_blocked();
                        let ms = started.elapsed().as_millis() as u64;
                        crate::playback_log::record(
                            "tp.reply",
                            json!({ "host": host, "path": path, "ms": ms }),
                        );
                        return Ok(Reply { data, ms });
                    }
                    Err(e) => {
                        last_err = format!("镜像 {host} 解密失败：{e}");
                        detail.push(last_err.clone());
                        continue;
                    }
                }
            }
            Err(e) => {
                last_err = format!("镜像 {host} 连接失败（DNS/网络/代理）：{e}");
                detail.push(last_err.clone());
                continue;
            }
        }
    }

    if blocked == API_HOSTS.len() {
        last_err = "当前网络出口被站点拦截（所有镜像均返回 403 blocked），请更换网络后重试".into();
    } else {
        // 一条都不通时，把「需要可达的域名」明确写出来：
        // 站点前端在 theporny.com，但业务接口全在 v2.* 上，
        // 代理规则只覆盖主域时就会「网页能开、App 连不上」。
        let hosts: Vec<&str> = API_HOSTS
            .iter()
            .filter_map(|h| h.strip_prefix("https://"))
            .collect();
        last_err = format!(
            "{}；业务接口在 {} 等域名上，请确认这些域名可直连或被代理覆盖（站点本身能打开不代表接口可达）。明细：{}",
            last_err,
            hosts.first().copied().unwrap_or("v2.cdn199.com"),
            detail.join(" | ")
        );
    }
    Err(last_err)
}

/// 详情响应 → 统一的 Detail 结构（前端 `types.ts` 的 `Detail`）。
///
/// thePorny 一个视频就是一条 `m3u8s` 数组，没有「集」的概念，所以固定合成 1 集。
pub fn to_detail(raw: &Value, id: &str) -> Value {
    let s = |k: &str| raw.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let n = |k: &str| raw.get(k).and_then(Value::as_i64).unwrap_or(0);

    let thumbnails: Vec<String> = raw
        .get("thumbnails")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let cover = thumbnails.first().cloned().unwrap_or_default();

    let m3u8s: Vec<String> = match raw.get("m3u8s").and_then(Value::as_array) {
        Some(a) => a
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        None => raw
            .get("m3u8")
            .and_then(Value::as_str)
            .map(|s| vec![s.to_string()])
            .unwrap_or_default(),
    };

    let tags: Vec<String> = raw
        .get("tags")
        .and_then(Value::as_str)
        .map(|t| {
            t.split([',', '，'])
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let title = {
        let t = s("title");
        if t.is_empty() { s("title_en") } else { t }
    };
    let author = {
        let u = s("user");
        if u.is_empty() { s("user_en") } else { u }
    };
    let duration = s("durationStr");

    json!({
        "id": id,
        "title": title,
        "description": s("description"),
        "cover": cover,
        "tags": tags,
        // 站点没有评分体系，给 0 让前端隐藏
        "score": 0,
        // thePorny 是单片视频，恒 1 集
        "episode_count": 1,
        "total_episodes": 1,
        "episodes": [{ "ep_num": 1, "title": title, "duration": 0, "status": 1 }],
        "counts": {
            "collect": n("favorites"),
            "comment": 0,
            "hot": n("views"),
            "like": n("likes"),
        },
        "author": {
            "id": 0,
            "name": author,
            "is_following": false,
            "following": 0,
            "like_count": 0,
        },
        "interaction": { "collected": false, "liked": false },
        "video_url": m3u8s.first().cloned().unwrap_or_default(),
        "video_url_hevc": Value::Null,
        "is_finished": true,
        "is_original": 1,
        "video_type": 1,
        "duration": 0,
        "created_at": raw
            .get("createdTime")
            .and_then(Value::as_i64)
            .map(|ms| {
                let secs = ms / 1000;
                let (y, m, d) = civil_from_days((secs / 86_400) as i64);
                let rem = secs % 86_400;
                format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}", rem / 3600, (rem % 3600) / 60, rem % 60)
            })
            .unwrap_or_default(),
        // 附加字段：线路数组与原始时长，前端按需用
        "m3u8s": m3u8s,
        "duration_text": duration,
    })
}

/// 列表项 → `VideoCard`。
pub fn to_card(raw: &Value) -> Value {
    let s = |k: &str| raw.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let n = |k: &str| raw.get(k).and_then(Value::as_i64).unwrap_or(0);
    let thumbnails: Vec<String> = raw
        .get("thumbnails")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let tags: Vec<String> = raw
        .get("tags")
        .and_then(Value::as_str)
        .map(|t| {
            t.split([',', '，'])
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let id = raw
        .get("id")
        .map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        .unwrap_or_default();
    let title = {
        let t = s("title");
        if t.is_empty() { s("title_en") } else { t }
    };
    let author = {
        let u = s("user");
        if u.is_empty() { s("user_en") } else { u }
    };
    json!({
        "id": id,
        "title": title,
        "cover": thumbnails.first().cloned().unwrap_or_default(),
        "description": s("description"),
        "tags": tags,
        "score": 0,
        "episode_count": 1,
        "total_episodes": 1,
        "duration": s("durationStr"),
        "hot": n("views"),
        "like_count": n("likes"),
        "collect_count": n("favorites"),
        "comment_count": 0,
        "is_finished": true,
        "is_original": 1,
        "created_at": raw
            .get("createdTime")
            .and_then(Value::as_i64)
            .map(|ms| {
                let secs = ms / 1000;
                let (y, m, d) = civil_from_days((secs / 86_400) as i64);
                let rem = secs % 86_400;
                format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}", rem / 3600, (rem % 3600) / 60, rem % 60)
            })
            .unwrap_or_default(),
        "author": { "id": 0, "name": author },
    })
}

/// thePorny 首页分类（来自前端 `cvideoCategories`，只保留内容类，去掉「我的收藏/语言」）。
pub const CATEGORIES: [(&str, &str); 20] = [
    ("recent", "国产91大神"),
    ("c0", "国产传媒全集"),
    ("japan", "日本高清AV"),
    ("banana", "汝工作室"),
    ("swag", "台湾Swag全集"),
    ("torture_all", "重口系列"),
    ("gcsm", "国产SM[全集]"),
    ("pissvids", "欧美重口"),
    ("c1", "麻豆视频"),
    ("c2", "91制片厂"),
    ("c3", "玩偶姐姐"),
    ("c4", "小鸟酱专题"),
    ("c5", "糖心Vlog"),
    ("c6", "天美传媒"),
    ("c7", "蜜桃传媒"),
    ("c8", "皇家华人"),
    ("c9", "星空传媒"),
    ("ca", "京东影业"),
    ("cc", "成人头条"),
    ("cd", "乌鸦传媒"),
];

pub fn categories() -> Value {
    json!(CATEGORIES
        .iter()
        .map(|(id, name)| json!({ "id": id, "name": name }))
        .collect::<Vec<_>>())
}

/* ───────────────────────── 业务命令 ───────────────────────── */

/// 当前线路对应的 `app` 字段（站点自己的主机名，不带 www）。
fn current_app() -> String {
    url::Url::parse(&crate::net::base())
        .ok()
        .and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string()))
        .unwrap_or_else(|| DEFAULT_APP.to_string())
}

/// 分页列表：`/sevenVideos?page=N&type=<cate>` 返回一个**裸数组**，没有 total/pages。
///
/// 前端靠 `pagination.pages` 判断「还有没有下一页」，所以这里在非空时把 pages 报成
/// `page + 1`，让它继续往下翻；真翻到空数组时 pages 回落到 page，前端自然停下。
pub async fn feed(page: u32, cate: &str) -> Result<Value, String> {
    let cate = safe_segment(cate).ok_or_else(|| "分类标识无效".to_string())?;
    let path = format!("/sevenVideos?page={page}&type={cate}");
    let r = post_js(&current_app(), &path, json!({})).await?;
    let arr = r
        .data
        .as_array()
        .ok_or_else(|| "列表接口返回的不是数组".to_string())?;
    let items: Vec<Value> = arr.iter().map(to_card).collect();
    let empty = items.is_empty();
    Ok(json!({
        "items": items,
        "pagination": {
            "page": page,
            "pages": if empty { page } else { page + 1 },
            "size": items.len(),
            "total": 0,
        },
    }))
}

/// 详情：`/sevenVideos/{id}`。
pub async fn detail(id: &str) -> Result<Value, String> {
    let id = safe_segment(id).ok_or_else(|| "视频 id 无效".to_string())?;
    let path = format!("/sevenVideos/{id}");
    let extra = json!({ "url_search": "" });
    let r = post_js(&current_app(), &path, extra).await?;
    Ok(to_detail(&r.data, &id))
}

/// 播放：thePorny 是单片视频，详情里直接给整条 `m3u8s`，没有「集」的概念。
///
/// `ep` 被忽略（前端恒传 1）；保留参数是为了与黄果 AI 的命令签名一致。
pub async fn play(id: &str, _ep: u32) -> Result<Value, String> {
    let d = detail(id).await?;
    let url = d
        .get("video_url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "该视频没有可播放地址（可能已下架或需要登录）".to_string())?;
    let title = d.get("title").and_then(Value::as_str).unwrap_or("");
    Ok(json!({
        "id": id,
        "ep_num": 1,
        "duration": 0,
        "title": title,
        "video_url": url,
        "streams": { "main": url },
        "m3u8s": d.get("m3u8s").cloned().unwrap_or_else(|| json!([url])),
    }))
}

/// 站点搜索页允许的 `filterCategory`（`select_filterCategory` 的 option 值）。
const SEARCH_CATES: [&str; 5] = ["all", "91", "taiwan", "japan", "eu"];

/// 搜索 / 「按分类 + 排序」浏览：`/searchSevenVideos` 走 POST body。
///
/// 这是站点唯一支持排序的入口（分类页 `/sevenVideos` 只有 page + type）：
///   - `keywords:"1"` 是站点自己的「不带关键词」写法；
///   - `sortBy:"time"` 最新、`sortBy:"views"` 最热；
///   - `filterCategory` 把结果限制在某个分类池（all / 91 / taiwan / japan / eu）。
pub async fn search(q: &str, page: u32) -> Result<Value, String> {
    search_sorted(q, page, None, None).await
}

/// 带排序 / 分类过滤的搜索。`sort` 取 `time`|`views`，`cate` 取 [`SEARCH_CATES`]。
pub async fn search_sorted(
    q: &str,
    page: u32,
    sort: Option<&str>,
    cate: Option<&str>,
) -> Result<Value, String> {
    let extra = search_body(q, page, sort, cate);
    let r = post_js(&current_app(), "/searchSevenVideos", extra).await?;
    let arr = r
        .data
        .as_array()
        .ok_or_else(|| "搜索接口返回的不是数组".to_string())?;
    let items: Vec<Value> = arr.iter().map(to_card).collect();
    let empty = items.is_empty();
    Ok(json!({
        "items": items,
        "keyword": q,
        "pagination": {
            "page": page,
            "pages": if empty { page } else { page + 1 },
            "size": items.len(),
            "total": 0,
        },
    }))
}

/// `/searchSevenVideos` 的业务字段。抽出来是为了能离线断言「排序真的传对了」。
///
/// 站点只认这两个排序值，非法输入一律回落成默认（与站点 `setSortBy` 的白名单一致），
/// 免得把任意字符串透传到上游。
fn search_body(q: &str, page: u32, sort: Option<&str>, cate: Option<&str>) -> Value {
    let sort_by = match sort {
        Some("views") => "views",
        _ => "time",
    };
    let filter = match cate {
        Some(c) if SEARCH_CATES.contains(&c) => c,
        _ => "all",
    };
    json!({
        "page": page,
        // 站点用 "1" 表示「不带关键词」，这是它自己的约定
        "keywords": if q.trim().is_empty() { "1" } else { q.trim() },
        "filterCategory": filter,
        "filterTimeInDays": "all",
        "filterViews": "all",
        "filterDurationInMins": "all",
        "sortBy": sort_by,
        "keywordLogic": "or",
    })
}

/// 相关推荐：站点没有「相关」接口，用作者名当关键词再搜一次。
pub async fn related(id: &str) -> Result<Value, String> {
    let d = detail(id).await?;
    let author = d
        .get("author")
        .and_then(|a| a.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if author.is_empty() {
        return Ok(json!({ "items": [] }));
    }
    // 站点自己的做法就是搜 `user_<作者名>`
    let r = search(&format!("user_{author}"), 1).await?;
    let items: Vec<Value> = r
        .get("items")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|c| c.get("id").and_then(Value::as_str) != Some(id))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({ "items": items }))
}

/// 站点把 `url` 当 JSON 字段直接拼成路由，**不做** URL 解码，所以这里不能编码，
/// 只能做字符白名单校验：id / 分类标识都是 `[A-Za-z0-9_-]`。
fn safe_segment(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > 64 {
        return None;
    }
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        .then(|| s.to_string())
}

#[cfg(test)]
mod tests {
    /// 设备号 / 镜像粘滞 / 解析模式 / 403 冷却都是**进程级全局状态**，
    /// 任何触碰它们的用例都必须串行——否则两条用例会互相清掉对方刚设的状态，
    /// 偶发失败（实测 63 条里偶尔挂 1 条）。
    static GLOBAL_STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn global_lock() -> std::sync::MutexGuard<'static, ()> {
        GLOBAL_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    use super::*;

    /// 真实线上样本（`POST /va` 的响应），用来锁死 KDF 与信封格式。
    #[test]
    fn decrypts_live_sample() {
        let v = decrypt_envelope("U2FsdGVkX18ocG/qQnDo8s5YWefT8OYk7eDy1PMeNfM=").expect("解密");
        assert_eq!(v["value"], "s");
    }

    /// 排序与分类过滤必须落成站点认得的两个排序值 + 五个分类值。
    ///
    /// 站点分类页 `/sevenVideos?type=` 根本没有排序参数（实测：带 sort/sortBy/order
    /// 都只发 `?page=&type=`），唯一支持排序的是搜索页的 `sortBy` + `filterCategory`。
    #[test]
    fn search_body_maps_sort_and_category_to_site_values() {
        // 最新（默认）
        let body = search_body("", 1, None, None);
        assert_eq!(body["sortBy"], "time");
        assert_eq!(body["filterCategory"], "all");
        // 站点用 "1" 表示「不带关键词」，所以空关键词=浏览全部
        assert_eq!(body["keywords"], "1");

        // 最热
        let body = search_body("", 2, Some("views"), Some("japan"));
        assert_eq!(body["sortBy"], "views");
        assert_eq!(body["filterCategory"], "japan");
        assert_eq!(body["page"], 2);
        // 站点筛选字段必须是 "all" 而不是空串，否则服务端过滤成空
        for k in ["filterTimeInDays", "filterViews", "filterDurationInMins"] {
            assert_eq!(body[k], "all", "{k} 应为 all");
        }

        // 五个合法分类原样透传
        for c in SEARCH_CATES {
            assert_eq!(search_body("", 1, None, Some(c))["filterCategory"], c);
        }

        // 非法输入不透传给上游：回落默认值
        let body = search_body("  ", 1, Some("drop table"), Some("../../etc"));
        assert_eq!(body["sortBy"], "time", "非法排序必须回落 time");
        assert_eq!(body["filterCategory"], "all", "非法分类必须回落 all");
        assert_eq!(body["keywords"], "1", "空白关键词应视为不带关键词");

        // 关键词原样保留
        assert_eq!(search_body("巨乳 合集", 1, None, None)["keywords"], "巨乳 合集");
    }

    /// 设备号必须**全进程固定一个**：站点自己也是把 `uu1d` 写一次 localStorage 后反复复用。
    ///
    /// 之前每次请求都生成新设备号，站点风控会把「同一 IP 上大量陌生设备」判为异常，
    /// 跑一会儿就拒绝连接——现象正是「用一阵子就断，换个网又好了」。
    #[test]
    fn device_uuid_is_stable_across_requests() {
        let _guard = global_lock();
        let a = device_uuid();
        let b = device_uuid();
        assert_eq!(a, b, "同一进程内设备号必须保持不变");
        // 多个并发请求也必须拿到同一个号
        let handles: Vec<_> = (0..8).map(|_| std::thread::spawn(device_uuid)).collect();
        for h in handles {
            assert_eq!(h.join().unwrap(), a, "并发请求不能各拿一个新设备号");
        }
        // 格式与站点一致：U + 14 位时间 + 4 位序号
        assert!(a.starts_with("U20"), "设备号应以 U20 开头，实际 {a}");
        assert_eq!(a.len(), 19, "设备号长度应为 19，实际 {a}");
        assert!(a[1..].chars().all(|c| c.is_ascii_digit()), "设备号应为纯数字后缀");
        // 请求体里带的必须就是这个固定值
        let body = build_body("theporny.com", "/getWhitelist", json!({}));
        assert_eq!(body["uuid"], a, "请求体必须使用固定设备号");
    }

    /// 镜像顺序：上次成功的那条排到最前，避免每个请求都从死掉的镜像开始重试。
    #[test]
    fn host_order_prefers_the_last_good_mirror() {
        let _guard = global_lock();
        // 默认按内置顺序
        assert_eq!(host_order()[0], API_HOSTS[0]);
        // 记住第 4 条后，它必须排到第一位，且顺序里不丢条目、不重复
        remember_host(API_HOSTS[3]);
        let order = host_order();
        assert_eq!(order[0], API_HOSTS[3], "上次成功的镜像应优先");
        assert_eq!(order.len(), API_HOSTS.len(), "不能丢镜像");
        let mut sorted = order.clone();
        sorted.sort_unstable();
        let mut expect = API_HOSTS.to_vec();
        expect.sort_unstable();
        assert_eq!(sorted, expect, "镜像集合必须与内置表一致");
        // 复位，避免影响其它用例
        if let Ok(mut cur) = STICKY_HOST.write() {
            *cur = None;
        }
    }

    /// 解析模式顺序：上次成功的模式排最前（默认仍是抗污染的 Pinned）。
    #[test]
    fn dns_mode_order_prefers_the_last_good_mode() {
        let _guard = global_lock();
        use crate::net::DnsMode;
        if let Ok(mut cur) = STICKY_DNS.write() {
            *cur = None;
        }
        assert!(matches!(dns_mode_order()[0], DnsMode::Pinned), "默认先试 Pinned");
        remember_dns_mode(DnsMode::System);
        let order = dns_mode_order();
        assert!(matches!(order[0], DnsMode::System), "上次成功的模式应优先");
        // 三种模式都要保留，不能因为记忆而漏掉
        assert!(order.iter().any(|m| matches!(m, DnsMode::Pinned)));
        assert!(order.iter().any(|m| matches!(m, DnsMode::PublicDns)));
        assert!(order.iter().any(|m| matches!(m, DnsMode::System)));
        if let Ok(mut cur) = STICKY_DNS.write() {
            *cur = None;
        }
    }

    /// 命中 403 blocked 后必须进入冷却，期间不再发任何请求。
    ///
    /// 站点会把 blocked 的 IP 判为可疑，我们继续猛打只会把封禁越拖越长，
    /// 用户看到的就是「用一阵子就断」。
    #[tokio::test]
    async fn blocked_enters_cooldown_and_stops_sending() {
        let _guard = global_lock();
        clear_blocked();
        assert!(blocked_remaining().is_none(), "初始不应处于冷却");

        mark_blocked();
        let left = blocked_remaining().expect("命中 blocked 后必须处于冷却");
        assert!(left <= BLOCKED_COOLDOWN && left.as_secs() >= 1, "冷却时长应在区间内");

        // 冷却期内 post_js 必须直接失败，且错误里带剩余秒数（不发起网络请求）
        let err = post_js("theporny.com", "/getWhitelist", json!({}))
            .await
            .expect_err("冷却期内不应发出请求");
        assert!(err.contains("秒后再试"), "错误应说明冷却，实际：{err}");
        assert!(err.contains("临时限制"), "错误应说明是被限制，实际：{err}");

        clear_blocked();
        assert!(blocked_remaining().is_none(), "清除后应恢复");
    }

    /// 冷却状态要在并发下也生效（多个页面同时请求不能一起突破）。
    #[tokio::test]
    async fn blocked_cooldown_holds_under_concurrency() {
        let _guard = global_lock();
        clear_blocked();
        mark_blocked();
        let mut handles = Vec::new();
        for _ in 0..16 {
            handles.push(tokio::spawn(async {
                post_js("theporny.com", "/getWhitelist", json!({})).await.is_err()
            }));
        }
        for h in handles {
            assert!(h.await.unwrap(), "并发请求在冷却期内都必须被挡住");
        }
        clear_blocked();
    }

    /// 设备号落盘后要能读回来（重启 App 不会换号）。
    ///
    /// 注意：这个用例会清空进程内的 UUID 缓存（模拟重启），所以它必须与
    /// `device_uuid_is_stable_across_requests` 串行。cargo test 默认多线程跑，
    /// 两个用例共享同一个全局 UUID，会互相干扰——用一个互斥锁把这两条串起来。
    #[test]
    fn device_uuid_survives_restart() {
        let dir = std::env::temp_dir().join(format!(
            "hghubx-uuid-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .subsec_nanos()
        ));
        let _guard = global_lock();
        std::fs::create_dir_all(&dir).unwrap();
        bind_uuid(&dir);
        let first = device_uuid();
        // 模拟重启：清掉内存缓存后重新 bind，应读回同一个号
        if let Ok(mut cur) = UUID.write() {
            *cur = None;
        }
        bind_uuid(&dir);
        let second = device_uuid();
        assert_eq!(first, second, "重启后设备号必须保持不变");
        assert!(dir.join("device.json").exists(), "设备号应落盘");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_garbage() {
        assert!(decrypt_envelope("not-base64!!").is_err());
        assert!(decrypt_envelope("QUJDREVGR0g=").is_err()); // "ABCDEFGH"，没有 Salted__ 头
    }

    #[test]
    fn body_carries_required_fields() {
        let b = build_body("theporny.com", "/sevenVideos/abc", json!({ "url_search": "?x=1" }));
        assert_eq!(b["app"], "theporny.com");
        assert_eq!(b["url"], "/sevenVideos/abc");
        assert_eq!(b["version"], VERSION);
        assert_eq!(b["theLink"], "novaluenull");
        assert_eq!(b["isStandalone"], false);
        assert_eq!(b["url_search"], "?x=1");
        // uuid 形如 U + 14 位时间 + 4 位随机
        let uuid = b["uuid"].as_str().unwrap();
        assert_eq!(uuid.len(), 19, "uuid={uuid}");
        assert!(uuid.starts_with('U'));
        assert!(uuid[1..].chars().all(|c| c.is_ascii_digit()));
    }

    #[test]
    fn detail_shape_matches_frontend() {
        let raw = json!({
            "id": "65f0", "title": "示例", "user": "作者", "thumbnails": ["https://x/1.jpg"],
            "m3u8s": ["https://x/a.m3u8", "https://x/b.m3u8"], "views": 42, "durationStr": "12:34",
            "tags": "国产,原创", "createdTime": 1_733_000_000_000i64,
        });
        let d = to_detail(&raw, "65f0");
        assert_eq!(d["id"], "65f0");
        assert_eq!(d["episode_count"], 1);
        assert_eq!(d["episodes"][0]["ep_num"], 1);
        assert_eq!(d["video_url"], "https://x/a.m3u8");
        assert_eq!(d["m3u8s"].as_array().unwrap().len(), 2);
        assert_eq!(d["counts"]["hot"], 42);
        assert_eq!(d["tags"][0], "国产");
        assert_eq!(d["author"]["name"], "作者");
        // 1733000000s → 2024-11-30 20:53:20 UTC
        assert_eq!(d["created_at"], "2024-11-30 20:53:20");
    }

    #[test]
    fn card_shape_matches_frontend() {
        let raw = json!({
            "id": 12345, "title": "t", "thumbnails": ["https://x/1.jpg"], "views": 7,
            "tags": "a,b", "user": "u", "durationStr": "1:02",
        });
        let c = to_card(&raw);
        // 数字 id 也要转成字符串，前端统一按字符串处理
        assert_eq!(c["id"], "12345");
        assert_eq!(c["cover"], "https://x/1.jpg");
        assert_eq!(c["hot"], 7);
        assert_eq!(c["tags"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn civil_dates_are_correct() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
    }

    /// 端到端：用真实 thePorny `/js` 服务端产生的密文，跑完整解包 + 字段映射。
    ///
    /// 这两段密文取自本地复刻的同协议服务端（AES 口令与 KDF 与线上一致），
    /// 用来锁死「信封 → JSON → 前端结构」这一整条链路，而不是只测单个函数。
    const LIST_CIPHER: &str = concat!(
            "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"
    );

    const DETAIL_CIPHER: &str = concat!(
            "U2FsdGVkX18R8V6rF+Lrf4ewBgc2ODqpwzkfJwn5McyRxHG7+lk6E8epQrqcZxVU3AscdlNzAWOGWGXlH+jatX7B3DW43VIt70iA",
            "+XwNr1WLKSV1E7PJuY3LPPTpTe0WxTfjqo+Toupo5+9Aw0sEshP/8FghSROYxLcYAsQfXKSVvwb9i48GKdScRx4/SWLahkltrYsf",
            "+E2Kz0B5me6OKJdXy3d5jq4B0tYqyfuiGLON/f7q1ln6HjSYB5SVDJcrF94Eo944GeR8g7hd4cQAVpSU1DOi0xEYdGRPdzLbFbUb",
            "KZVsQ4vFaW4r8Uly6mC7H2Kgxhw1refYsAxsnH3Zc5u8JkR+Xx20cfOTNOH8ol3B7pB0ss8E5XH32MWRPQxaAa27wySFnA41+SFx",
            "nSHvsWDqJgREMsnOXu2aMoGZ2uI2bBmiACn6k9KriN+6ieHJh5tr6y2wP2MRq/zZAyTS7g=="
    );

    #[test]
    fn end_to_end_list_and_detail() {
        // 1) 列表：裸数组 → Paged<VideoCard>
        let list = decode_body(&format!("{{\"r\":\"{}\"}}", LIST_CIPHER)).expect("列表解密");
        let arr = list.as_array().expect("列表是数组");
        assert_eq!(arr.len(), 6, "示例服务端返回 6 条");
        let cards: Vec<Value> = arr.iter().map(to_card).collect();
        // 字符串 id 必须原样保留（这是前端 VideoId 的契约）
        assert!(cards[0]["id"].is_string(), "id 必须是字符串");
        assert_eq!(cards[0]["id"], "65f000000001");
        assert_eq!(cards[0]["episode_count"], 1, "单片视频恒 1 集");
        assert_eq!(cards[0]["total_episodes"], 1);
        assert_eq!(cards[0]["hot"], 1201, "views → hot");
        assert_eq!(cards[0]["tags"].as_array().unwrap().len(), 2, "逗号分隔 tags 要拆开");
        assert_eq!(cards[0]["author"]["name"], "示例作者");
        assert_eq!(cards[0]["duration"], "24:35");

        // 2) 详情：带 m3u8s → Detail
        let raw = decode_body(&format!("{{\"r\":\"{}\"}}", DETAIL_CIPHER)).expect("详情解密");
        let d = to_detail(&raw, "65f000000005");
        assert_eq!(d["id"], "65f000000005");
        assert_eq!(d["episode_count"], 1);
        assert_eq!(d["episodes"][0]["ep_num"], 1);
        assert_eq!(d["video_url"], "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8");
        assert_eq!(d["m3u8s"].as_array().unwrap().len(), 1);
        assert_eq!(d["counts"]["hot"], 1205);
    }

    /// 联网诊断：把每个镜像的真实返回打出来（不置断言，只看结果）。
    ///
    /// ```text
    /// cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored live_tp_probe --nocapture
    /// ```
    ///
    /// 用来回答「thePorny 为什么连不上」：能看到是 DNS、代理、403 blocked，
    /// 还是解密失败，以及三个镜像各自的结果。
    #[tokio::test]
    #[ignore = "联网诊断：请求真实上游，手动用 --ignored 运行"]
    async fn live_tp_probe() {
        for host in API_HOSTS {
            let started = Instant::now();
            let r = post_js(DEFAULT_APP, "/getWhitelist", json!({})).await;
            let ms = started.elapsed().as_millis();
            match r {
                Ok(reply) => println!(
                    "{host:<28} OK  {ms}ms（实际命中 {}）data={}",
                    reply.ms, reply.data
                ),
                Err(e) => println!("{host:<28} ERR {ms}ms {e}"),
            }
        }
    }

    #[test]
    fn category_list_is_stable() {
        let cats = categories();
        let arr = cats.as_array().unwrap();
        assert!(arr.len() >= 10, "thePorny 分类应有十余个");
        assert_eq!(arr[0]["id"], "recent");
        assert!(arr.iter().all(|c| c["id"].as_str().is_some_and(|s| !s.contains(' '))), "分类 id 不能带空格");
    }
}
