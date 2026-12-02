//! 视频源（站点线路）：内置主站 + 用户手动添加的同后台镜像。
//!
//! 只做手动切换与检测，不抓发布页、不自动选线。用户添加的地址**不**进入可信表，
//! 因此不会携带登录凭据（见 [`crate::net::trusted_auth_origin`]）。
//!
//! 站点有**两套互不兼容的后端协议**，由 [`Protocol`] 标记，业务命令据此分发：
//!
//! | | [`Protocol::Hg`] | [`Protocol::ThePorny`] |
//! |---|---|---|
//! | 通道 | `GET/POST /api/*` | `POST /js`（路径在请求体里） |
//! | 信封 | `{status:1,data}` | `{r:"<base64 AES>"}` |
//! | 视频 id | 数字 | 字符串 |
//! | 集数 | 多集 | 单片（恒 1 集） |
//!
//! 协议跟着**站点主机名**走：内置表里写死，用户添加的镜像按主机名后缀推断
//! （见 [`protocol_of`]），推不出来就按黄果 AI 处理，保持旧行为不变。

use serde_json::{json, Value};
use std::sync::RwLock;
use std::time::{Duration, Instant};

/// 站点后端协议。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Protocol {
    /// 黄果 AI：`/api/*` + `{status,data}` 信封。
    Hg,
    /// thePorny：`POST /js` + AES 信封（见 [`crate::tp`]）。
    ThePorny,
    /// missav123：没有 API，用隐藏 WebView 抓 HTML（见 [`crate::missav`]）。
    Missav,
}

impl Protocol {
    /// 前端展示与持久化用的稳定字符串。
    pub fn id(self) -> &'static str {
        match self {
            Protocol::Hg => "hg",
            Protocol::ThePorny => "theporny",
            Protocol::Missav => "missav",
        }
    }
}

/// 内置视频源：写死在客户端里，不依赖任何外部页面。
///
/// `.ai` 曾是固定线路 2，但 2026-12-02 实测其 `/api/videos` 返回 404（nginx 页面），
/// 不是可用的同服务入口，因此不再内置；用户仍可手动添加并自行检测。
pub const FIXED: [(&str, &str, Protocol); 3] = [
    ("主站", "https://huangguoai.com", Protocol::Hg),
    ("thePorny", "https://theporny.com", Protocol::ThePorny),
    ("missav123", "https://missav123.com", Protocol::Missav),
];

/// missav123 的姊妹镜像（同一套页面结构）。
pub const MISSAV_HOSTS: [&str; 2] = ["missav123.com", "missav.com"];

/// thePorny 的同模板姊妹站（同一份 SPA + 同一个 `/js` 网关，只是 `app` 不同）。
/// 这些主机名用同一个协议适配层，用户手填时能自动识别。
pub const THEPORNY_HOSTS: [&str; 4] = [
    "theporny.com",
    "madoumedia.org",
    "xchina.day",
    "xchina.tube",
];

/// 单条线路探测超时
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

/// 可信镜像表：只在将来接入经签名验证的发布来源时写入。用户手填地址永不写入，
/// 选中、落盘、重启恢复都不会让它获得携带凭据的资格。
static TRUSTED_MIRRORS: RwLock<Vec<String>> = RwLock::new(Vec::new());
/// 这个 origin 是不是已验证的可信镜像（当前恒为空表）。
pub fn is_trusted_mirror(origin: &str) -> bool {
    TRUSTED_MIRRORS
        .read()
        .map(|l| l.iter().any(|x| x == origin))
        .unwrap_or(false)
}

/// 主机名 → 协议。先查内置表，再按 thePorny 姊妹站后缀判断，最后回落到黄果 AI。
pub fn protocol_of(origin: &str) -> Protocol {
    let host = url::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default();
    if let Some((_, _, p)) = FIXED.iter().find(|(_, url, _)| {
        url::Url::parse(url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
            .is_some_and(|h| h == host)
    }) {
        return *p;
    }
    if THEPORNY_HOSTS.iter().any(|h| host == *h) || host.contains("theporny") {
        return Protocol::ThePorny;
    }
    if MISSAV_HOSTS.iter().any(|h| host == *h) || host.contains("missav") {
        return Protocol::Missav;
    }
    Protocol::Hg
}

/// 当前线路的协议。
pub fn current_protocol() -> Protocol {
    protocol_of(&crate::net::base())
}

pub fn fixed() -> Value {
    json!(FIXED
        .iter()
        .map(|(name, url, p)| json!({ "name": name, "url": url, "protocol": p.id() }))
        .collect::<Vec<_>>())
}

/// 镜像列表：内置源已固定，不再抓发布页、不探镜像。
/// 保留命令签名与返回结构，前端看到的始终是空列表。
pub async fn mirrors() -> Result<Value, String> {
    Ok(json!({
        "source": "",
        "items": [],
        "recommended": [],
    }))
}

/// 一次批检最多处理的地址数，避免前端误传超长列表。
const PROBE_MAX: usize = 64;

/// 可达性探测（并发 6 条一组）。只报结果，不做自动切换、不带任何凭据。
pub async fn probe(urls: Vec<String>) -> Value {
    let mut out: Vec<Value> = Vec::new();
    let urls: Vec<String> = urls.into_iter().take(PROBE_MAX).collect();
    for chunk in urls.chunks(6) {
        let mut handles = Vec::new();
        for u in chunk {
            let u = u.clone();
            handles.push(tokio::spawn(async move { probe_one(u).await }));
        }
        for h in handles {
            if let Ok(v) = h.await {
                out.push(v);
            }
        }
    }
    json!(out)
}

/// 探测一条视频源：按它自己的协议探真接口，别只看首页。
///
/// - 黄果 AI：`/api/videos?page=1&size=1` 返回 200 且业务 `status == 1`
/// - thePorny：`POST /js` 发一次 `/getWhitelist`，能解密出 JSON
///
/// 首页 200 不算可用——`.ai` 就是首页可开、`/api` 全 404；thePorny 则是
/// SPA 外壳是静态文件、被 WAF 拦的是 `/js` 业务通道。
async fn probe_one(url: String) -> Value {
    let Some(origin) = crate::net::normalize_base(&url) else {
        return json!({ "url": url, "ok": false, "ms": 0, "error": "地址无效（需要纯 HTTPS 站点地址，禁止内网）" });
    };
    match protocol_of(&origin) {
        Protocol::Hg => probe_hg(&url, &origin).await,
        Protocol::ThePorny => probe_theporny(&url, &origin).await,
        Protocol::Missav => probe_missav(&url, &origin).await,
    }
}

/// missav123 判活：首页必须返回真实页面（不是 CF 挑战页）。
///
/// 这个站点的正文需要 TLS 指纹模拟才能取到（见 [`crate::missav_http`]），
/// 但探活只需要「站点是否可达」，所以用普通 GET 看响应体：
/// CF 挑战页（`Just a moment`）判定为不可用，真实页面判定为可用。
async fn probe_missav(url: &str, origin: &str) -> Value {
    let target = format!("{origin}/");
    let started = Instant::now();
    match crate::net::get(&target, PROBE_TIMEOUT, Some("text/html"), None).await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            let ms = started.elapsed().as_millis() as u64;
            let challenged = body.contains("Just a moment") || body.contains("cf-challenge");
            let ok = status == 200 && !challenged;
            let mut out = json!({
                "url": url, "ok": ok, "status": status, "ms": ms, "protocol": "missav",
            });
            if challenged {
                out["error"] = json!("站点要求人机验证（需要在 App 内打开一次该源）");
            } else if status != 200 {
                out["error"] = json!(format!("HTTP {status}"));
            }
            out
        }
        Err(e) => json!({ "url": url, "ok": false, "ms": 0, "protocol": "missav", "error": e }),
    }
}

async fn probe_hg(url: &str, origin: &str) -> Value {
    let target = format!("{origin}{AUTO_PROBE_PATH}");
    let started = Instant::now();
    let res = crate::net::get(&target, PROBE_TIMEOUT, Some("application/json"), None).await;
    match res {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            let ms = started.elapsed().as_millis() as u64;
            let business_ok = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v.get("status").and_then(Value::as_i64))
                == Some(1);
            let ok = status == 200 && business_ok;
            let mut out = json!({ "url": url, "ok": ok, "status": status, "ms": ms, "protocol": "hg" });
            if status == 200 && !business_ok {
                out["error"] = json!("接口返回内容无效");
            }
            out
        }
        Err(e) => json!({ "url": url, "ok": false, "ms": started.elapsed().as_millis() as u64, "error": e, "protocol": "hg" }),
    }
}

async fn probe_theporny(url: &str, origin: &str) -> Value {
    let app = url::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| origin.to_string());
    let started = Instant::now();
    match crate::tp::post_js(&app, "/getWhitelist", json!({})).await {
        Ok(_) => json!({
            "url": url, "ok": true, "status": 200,
            "ms": started.elapsed().as_millis() as u64,
            "protocol": "theporny",
        }),
        Err(e) => {
            let ms = started.elapsed().as_millis() as u64;
            // 把「被 WAF 拦」和「站点本身挂了」区分开：前者换网络就能好
            let status = if e.contains("blocked") { 403 } else { 0 };
            let mut out = json!({ "url": url, "ok": false, "ms": ms, "protocol": "theporny", "error": e });
            if status > 0 {
                out["status"] = json!(status);
            }
            out
        }
    }
}

/* ───────────────────────── 自动选线 ───────────────────────── */

/// 自动选线的主站候选（唯一线路）。
pub const AUTO_LINES: [(&str, &str); 1] = [("main", crate::net::DEFAULT_BASE)];
/// 判活就打这一个请求，成本等于 ping：能返回 200 就是这条线路能用。
const AUTO_PROBE_PATH: &str = "/api/videos?page=1&size=1";
/// 探测超时：只在启动/换网时用，等太久不如直接用另一条。
const AUTO_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// 一条候选线路的探测结果。自动选线已停用，但结构保留给将来的多线路探测。
#[derive(Clone)]
#[allow(dead_code)]
pub struct Hit {
    pub tier: &'static str,
    pub url: String,
    pub ok: bool,
    pub reachable: bool,
    pub ms: u64,
    pub status: Option<u16>,
}

impl Hit {
    #[allow(dead_code)]
    fn json(&self) -> Value {
        json!({
            "tier": self.tier,
            "url": self.url,
            "ok": self.ok,
            "reachable": self.reachable,
            "ms": self.ms,
            "status": self.status,
        })
    }
}

async fn probe_hit(tier: &'static str, url: &str) -> Hit {
    let target = format!("{}{}", url.trim_end_matches('/'), AUTO_PROBE_PATH);
    let started = Instant::now();
    let res = crate::net::get(&target, AUTO_PROBE_TIMEOUT, Some("application/json"), None).await;
    let ms = started.elapsed().as_millis() as u64;
    match res {
        Ok(r) => {
            let status = r.status().as_u16();
            Hit {
                tier,
                url: url.to_string(),
                // 只看接口：首页 200 不代表能用（.ai 就是 200 + /api 全 404）
                ok: status == 200,
                reachable: status < 500,
                ms,
                status: Some(status),
            }
        }
        Err(_) => Hit {
            tier,
            url: url.to_string(),
            ok: false,
            reachable: false,
            ms,
            status: None,
        },
    }
}

/// 自动选线：唯一播放源固定为 huangguoai.com，不再探测、不再切镜像。
///
/// 保留返回结构与 `reason` 字段；`base` 恒为主站，前端据此只会停在 main。
pub async fn auto_pick() -> Value {
    let (main_tier, main_url) = AUTO_LINES[0];
    json!({
        "base": main_url,
        "tier": main_tier,
        "ms": 0,
        "reason": "main-fixed",
        "candidates": [{
            "tier": main_tier,
            "url": main_url,
            "ok": true,
            "reachable": true,
            "ms": 0,
            "status": null,
        }],
    })
}
/// 回切主站：主站就是唯一线路，恒返回主站可用，不发请求。
pub async fn try_main() -> Value {
    let (tier, url) = AUTO_LINES[0];
    json!({
        "ok": true,
        "base": url,
        "tier": tier,
        "ms": 0,
        "status": null,
    })
}
/// 判活「当前线路」：按当前线路自己的协议探真接口。
///
/// 只看首页不行——`.ai` 首页 200、`/api` 全 404，首页判活会把体检结论骗成「通」，
/// 于是坏线路一直不被换掉。thePorny 同理：SPA 外壳是静态文件，被拦的是 `/js`。
pub async fn health() -> Value {
    let current = crate::net::base();
    let protocol = protocol_of(&current);
    match protocol {
        Protocol::Hg => {
            let hit = probe_hit("current", &current).await;
            json!({
                "base": current,
                "protocol": protocol.id(),
                "ok": hit.ok,
                "ms": hit.ms,
                "status": hit.status,
            })
        }
        Protocol::Missav => {
            let hit = probe_missav(&current, &current).await;
            json!({
                "base": current,
                "protocol": protocol.id(),
                "ok": hit["ok"].clone(),
                "ms": hit["ms"].clone(),
                "status": hit["status"].clone(),
                "error": hit.get("error").cloned().unwrap_or(Value::Null),
            })
        }
        Protocol::ThePorny => {
            let app = url::Url::parse(&current)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
                .unwrap_or_else(|| current.clone());
            let started = Instant::now();
            match crate::tp::post_js(&app, "/getWhitelist", json!({})).await {
                Ok(r) => json!({
                    "base": current, "protocol": protocol.id(),
                    "ok": true, "ms": r.ms, "status": 200,
                }),
                Err(e) => {
                    let blocked = e.contains("blocked");
                    json!({
                        "base": current, "protocol": protocol.id(),
                        "ok": false,
                        "ms": started.elapsed().as_millis() as u64,
                        "status": if blocked { json!(403) } else { Value::Null },
                        "error": e,
                    })
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_protocols_are_distinct() {
        assert_eq!(protocol_of("https://huangguoai.com"), Protocol::Hg);
        assert_eq!(protocol_of("https://theporny.com"), Protocol::ThePorny);
        assert_eq!(protocol_of("https://madoumedia.org"), Protocol::ThePorny);
        assert_eq!(protocol_of("https://xchina.day"), Protocol::ThePorny);
    }

    #[test]
    fn unknown_host_falls_back_to_hg() {
        // 用户手填的任意地址：推不出协议就保持旧行为，不能误判成 thePorny
        assert_eq!(protocol_of("https://example.com"), Protocol::Hg);
        assert_eq!(protocol_of("https://mirror.example.org"), Protocol::Hg);
    }

    #[test]
    fn fixed_table_exposes_protocol() {
        let list = fixed();
        let arr = list.as_array().unwrap();
        assert_eq!(arr.len(), FIXED.len(), "内置源数量应与 FIXED 一致");
        assert_eq!(arr[0]["protocol"], "hg");
        assert_eq!(arr[1]["protocol"], "theporny");
        assert_eq!(arr[2]["protocol"], "missav");
        // 三个内置源必须各用一个不同的协议标识
        let ids: Vec<&str> = arr.iter().filter_map(|v| v["protocol"].as_str()).collect();
        assert_eq!(ids, vec!["hg", "theporny", "missav"]);
    }

    /// missav 的主机名（含姊妹站）必须识别成自己的协议。
    #[test]
    fn missav_hosts_are_recognised() {
        assert_eq!(protocol_of("https://missav123.com"), Protocol::Missav);
        assert_eq!(protocol_of("https://missav.com"), Protocol::Missav);
        // 不能被误判成其它协议
        assert_eq!(protocol_of("https://theporny.com"), Protocol::ThePorny);
        assert_eq!(protocol_of("https://huangguoai.com"), Protocol::Hg);
    }

    /// 手动跑：`cargo test --lib -- --ignored lines::tests::mirrors_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求上游镜像列表，手动用 --ignored 运行"]
    async fn mirrors_live() {
        match mirrors().await {
            Ok(v) => println!("{}", serde_json::to_string_pretty(&v).expect("json")),
            Err(e) => panic!("mirrors failed: {e}"),
        }
    }

    /// 手动跑：`cargo test --lib -- --ignored lines::tests::probe_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：探测上游线路连通性，手动用 --ignored 运行"]
    async fn probe_live() {
        let urls = vec![
            "https://huangguoai.com".to_string(),
            "https://theporny.com".to_string(),
        ];
        println!(
            "{}",
            serde_json::to_string_pretty(&probe(urls).await).expect("json")
        );
    }
}
