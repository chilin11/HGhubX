//! missav123 的 HTTP 通道：**TLS 指纹模拟**（wreq + BoringSSL）。
//!
//! 为什么不用 WebView（2026-12-02 实测，两层结论）：
//!
//! | 方式 | 站点 HTML | 媒体 CDN |
//! |---|---|---|
//! | `curl` / `reqwest`(rustls) + 全套浏览器头 | 403 `Just a moment` | 403 |
//! | `curl` + 真实 `cf_clearance` cookie | 403（cookie 绑定指纹） | 403 |
//! | 真实 Chromium（headless） | 200 | 200 |
//! | **`wreq` + `Emulation::Chrome131`** | **200** | **200** |
//!
//! Cloudflare 校验的是 TLS 指纹（JA3/JA4 + ALPN + HTTP/2 设置），换请求头没用。
//! `wreq` 用打过补丁的 BoringSSL 把 ClientHello 做得和真 Chrome 一致，所以能直接
//! 过，**不需要 cookie、不需要挑战、也不需要浏览器窗口**。
//!
//! 这不只是「更省事」：Tauri 在 Android/iOS 上创建第二个窗口需要额外的
//! Activity，隐藏 WebView 方案在手机上根本跑不起来（实测 `cargo build
//! --target aarch64-linux-android` 前的那版 `skip_taskbar` 就编译失败）。
//! 纯 Rust 通道在三端行为完全一致。
//!
//! 媒体 CDN（`c.surrit.com`）额外要求 `Referer: https://missav123.com/`：
//! 少了它、或换成别的站点，都返回 403（实测）。

use once_cell::sync::Lazy;
use std::time::Duration;
use wreq::redirect;
use wreq::Client;
use wreq_util::Emulation;

/// 单次请求超时。CF 放行后就是普通 HTTPS，给 20 秒足够。
const TIMEOUT: Duration = Duration::from_secs(20);

/// 站点要求的 Referer（媒体 CDN 靠它判来源，见模块注释）。
pub const SITE_REFERER: &str = "https://missav123.com/";

/// 全局复用一个 Client：TLS 会话与 HTTP/2 连接可以复用，比每次握手快一个量级。
///
/// 构建失败时回退到默认 Client（行为退化成普通 reqwest，会 403，但不会 panic）。
static CLIENT: Lazy<Option<Client>> = Lazy::new(|| {
    Client::builder()
        .emulation(Emulation::Chrome131)
        .timeout(TIMEOUT)
        // 站点会把 `/cn/` 301 到 `/dm247/cn`（分站前缀每次部署都可能变），
        // 不跟随重定向就只能拿到一个空跳转。
        .redirect(redirect::Policy::limited(5))
        .build()
        .ok()
});

fn client() -> Result<&'static Client, String> {
    CLIENT
        .as_ref()
        .ok_or_else(|| "初始化 TLS 通道失败（BoringSSL 不可用）".to_string())
}

/// 抓一个站内相对路径的 HTML。
///
/// `path` 必须是站内相对路径（由 [`crate::missav::sanitize_path`] 校验过）。
pub async fn get_html(path: &str) -> Result<String, String> {
    let url = format!("{}{}", crate::missav::ORIGIN, path);
    let resp = client()?
        .get(&url)
        .header("Referer", SITE_REFERER)
        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
        .send()
        .await
        .map_err(|e| format!("请求站点失败：{e}"))?;

    let status = resp.status().as_u16();
    let body = resp.text().await.map_err(|e| format!("读取页面失败：{e}"))?;

    if status == 403 && (body.contains("Just a moment") || body.contains("cf-challenge")) {
        return Err("站点要求人机验证（Cloudflare 拒绝了当前 TLS 指纹）".into());
    }
    if status != 200 {
        return Err(format!("站点返回 HTTP {status}"));
    }
    if body.is_empty() {
        return Err("站点返回了空页面".into());
    }
    Ok(body)
}

/// 抓任意媒体地址（m3u8 / 分片 / 封面），自动带站点 Referer。
///
/// 返回 `(Content-Type, bytes)`。
pub async fn get_media(url: &str) -> Result<(Option<String>, Vec<u8>), String> {
    let resp = client()?
        .get(url)
        .header("Referer", SITE_REFERER)
        .send()
        .await
        .map_err(|e| format!("请求媒体失败：{e}"))?;

    let status = resp.status().as_u16();
    if status != 200 {
        return Err(format!("媒体返回 HTTP {status}"));
    }
    let ctype = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let bytes = resp.bytes().await.map_err(|e| format!("读取媒体失败：{e}"))?;
    Ok((ctype, bytes.to_vec()))
}

/// 这个地址是不是 missav 的媒体 CDN（需要 TLS 指纹 + Referer）。
///
/// 媒体层据此决定「走普通 reqwest」还是「走本模块」。
pub fn is_surrit(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|h| h == "surrit.com" || h.ends_with(".surrit.com"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surrit_hosts_are_recognised() {
        assert!(is_surrit("https://c.surrit.com/abc/playlist.m3u8"));
        assert!(is_surrit("https://d.surrit.com/x/cover-t.jpg"));
        assert!(is_surrit("https://surrit.com/x"));
        // 不能把无关站点误判成媒体 CDN
        assert!(!is_surrit("https://missav123.com/cn/"));
        assert!(!is_surrit("https://notsurrit.com/x"));
        assert!(!is_surrit("https://surrit.com.evil.example/x"));
        assert!(!is_surrit(""));
    }

    /// 手动跑：`cargo test --lib -- --ignored missav_http::tests::live_fetch -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求真实站点，手动用 --ignored 运行"]
    async fn live_fetch() {
        let html = get_html("/cn/").await.expect("首页");
        assert!(html.contains("thumbnail"), "首页应有卡片");
        assert!(!html.contains("Just a moment"), "不应是挑战页");
        println!("首页 {} 字节", html.len());
    }

    /// 封面：列表页拿到的每个 cover 地址都必须能取到真实 JPEG。
    ///
    /// 手动跑：`cargo test --lib -- --ignored missav_http::tests::live_covers -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求真实站点，手动用 --ignored 运行"]
    async fn live_covers() {
        let home = get_html(crate::missav::HOME_PATH).await.expect("首页");
        let items = crate::missav::parse_list(&home);
        assert!(items.len() >= 10, "首页卡片太少：{}", items.len());
        let mut ok = 0;
        let mut fail = Vec::new();
        for item in &items {
            let url = item["cover"].as_str().unwrap_or_default();
            if url.is_empty() {
                fail.push("(空地址)".to_string());
                continue;
            }
            match crate::media::load_image(url).await {
                Ok((kind, bytes)) => {
                    if kind.starts_with("image/") && bytes.len() > 2000 {
                        ok += 1;
                    } else {
                        fail.push(format!("{url} → {kind} {}B", bytes.len()));
                    }
                }
                Err(e) => fail.push(format!("{url} → {e}")),
            }
        }
        println!("封面 {ok}/{} 成功", items.len());
        for f in &fail {
            println!("  失败：{f}");
        }
        assert!(fail.is_empty(), "{} 张封面失败", fail.len());
    }

    /// 并发封面：模拟列表页一屏几十张同时请求（前端就是这样打的）。
    ///
    /// 手动跑：`cargo test --lib -- --ignored missav_http::tests::live_covers_concurrent -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求真实站点，手动用 --ignored 运行"]
    async fn live_covers_concurrent() {
        let mut urls = Vec::new();
        for path in [crate::missav::HOME_PATH, "/cn/search/%E5%B7%A8%E4%B9%B3?page=1"] {
            let html = get_html(path).await.expect("页面");
            for item in crate::missav::parse_list(&html) {
                let url = item["cover"].as_str().unwrap_or_default().to_string();
                if !url.is_empty() && !urls.contains(&url) {
                    urls.push(url);
                }
            }
        }
        println!("并发取 {} 张封面", urls.len());
        let mut tasks = Vec::new();
        for url in urls {
            tasks.push(tokio::spawn(async move {
                let r = crate::media::load_image(&url).await;
                (url, r.map(|(k, b)| (k, b.len())))
            }));
        }
        let mut ok = 0;
        let mut fail = Vec::new();
        for t in tasks {
            let (url, r) = t.await.expect("join");
            match r {
                Ok((kind, n)) if kind.starts_with("image/") && n > 2000 => ok += 1,
                Ok((kind, n)) => fail.push(format!("{url} → {kind} {n}B")),
                Err(e) => fail.push(format!("{url} → {e}")),
            }
        }
        println!("并发封面 {ok} 成功，{} 失败", fail.len());
        for f in &fail {
            println!("  失败：{f}");
        }
        assert!(fail.is_empty(), "并发下 {} 张封面失败", fail.len());
    }

    /// 分类第 1 页的封面：用户报「每个分类第一页十来张都看不到缩略图」。
    ///
    /// 手动跑：`cargo test --lib -- --ignored missav_http::tests::live_category_first_page_covers -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求真实站点，手动用 --ignored 运行"]
    async fn live_category_first_page_covers() {
        let home = get_html(crate::missav::HOME_PATH).await.expect("首页");
        for tail in ["release", "new", "chinese-subtitle", "uncensored-leak"] {
            let Some(base) = crate::missav::category_path(&home, tail) else {
                println!("{tail}: 首页没有这个分类路径");
                continue;
            };
            let path = crate::missav::page_path(&base, 1);
            let html = get_html(&path).await.expect("分类页");
            let items = crate::missav::parse_list(&html);
            let mut ok = 0;
            let mut fail = Vec::new();
            for item in &items {
                let url = item["cover"].as_str().unwrap_or_default();
                match crate::media::load_image(url).await {
                    Ok((kind, bytes)) if kind.starts_with("image/") && bytes.len() > 2000 => ok += 1,
                    Ok((kind, bytes)) => fail.push(format!("{url} → {kind} {}B", bytes.len())),
                    Err(e) => fail.push(format!("{url} → {e}")),
                }
            }
            println!("{tail:18} 卡片 {:2} 张，封面 {ok} 成功，{} 失败", items.len(), fail.len());
            for f in &fail {
                println!("   失败：{f}");
            }
            assert!(fail.is_empty(), "{tail} 第 1 页有 {} 张封面失败", fail.len());
        }
    }

    /// 二级目录：女优 / 类别先列条目，选中条目后必须是视频列表。
    ///
    /// 手动跑：`cargo test --lib -- --ignored missav_http::tests::live_directories -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求真实站点，手动用 --ignored 运行"]
    async fn live_directories() {
        let home = get_html(crate::missav::HOME_PATH).await.expect("首页");
        for tail in ["actresses", "genres"] {
            let base = crate::missav::category_path(&home, tail)
                .unwrap_or_else(|| panic!("首页找不到 {tail} 的路径"));
            println!("{tail} 路径 = {base}");
            let html = get_html(&base).await.expect("目录页");
            let entries = crate::missav::parse_directory(&html, tail);
            assert!(!entries.is_empty(), "{tail} 目录页应有条目");
            println!("  {} 个条目，前 5：{:?}", entries.len(),
                entries.iter().take(5).map(|(_, n)| n.as_str()).collect::<Vec<_>>());
            assert!(!entries.iter().any(|(id, _)| id.eq_ignore_ascii_case("ranking")),
                "{tail} 目录不该含导航项 ranking");

            // 选中第一个条目 → 必须是视频列表
            let (item, name) = &entries[0];
            let path = crate::missav::directory_path(tail, item).expect("条目路径");
            let list = get_html(&path).await.expect("条目视频页");
            let cards = crate::missav::parse_list(&list);
            println!("  选中「{name}」→ {path} → {} 张卡", cards.len());
            assert!(!cards.is_empty(), "{tail}/{name} 应有视频卡");
        }
    }

    /// 全链路：首页 → 分类 → 搜索 → 详情 → 播放列表 → 分片。
    ///
    /// 手动跑：`cargo test --lib -- --ignored missav_http::tests::live_end_to_end -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求真实站点，手动用 --ignored 运行"]
    async fn live_end_to_end() {
        // 1) 首页 → 分类路径
        let home = get_html(crate::missav::HOME_PATH).await.expect("首页");
        let items = crate::missav::parse_list(&home);
        assert!(!items.is_empty(), "首页应有卡片");
        println!("首页卡片 {}", items.len());

        // 2) 分类页（先从首页解出真实前缀）
        let base = crate::missav::category_path(&home, "release").expect("分类路径");
        let path = crate::missav::page_path(&base, 1);
        let list = get_html(&path).await.expect("分类页");
        let cards = crate::missav::parse_list(&list);
        assert!(!cards.is_empty(), "分类页应有卡片：{path}");
        println!("分类 {path} → {} 张，共 {} 页", cards.len(), crate::missav::parse_pages(&list));

        // 3) 搜索（中文关键词）
        let sp = crate::missav::search_path("巨乳", 1);
        let shtml = get_html(&sp).await.expect("搜索页");
        println!("搜索「巨乳」→ {} 张", crate::missav::parse_list(&shtml).len());

        // 4) 详情 → 播放地址
        let slug = cards[0]["id"].as_str().expect("slug");
        let dpath = crate::missav::detail_path(slug).expect("详情路径");
        let detail = get_html(&dpath).await.expect("详情页");
        let parsed = crate::missav::parse_detail(&detail, slug);
        let play = parsed["video_url"].as_str().unwrap_or_default().to_string();
        assert!(!play.is_empty(), "详情页必须能推出播放地址：{slug}");
        println!("详情 {slug} → {play}");

        // 5) 主清单
        let (_, master) = get_media(&play).await.expect("主清单");
        let master_text = String::from_utf8_lossy(&master).to_string();
        assert!(master_text.starts_with("#EXTM3U"), "主清单应是 HLS");
        let variant = master_text
            .lines()
            .find(|l| !l.trim().is_empty() && !l.starts_with('#'))
            .expect("子清单地址")
            .trim()
            .to_string();
        println!("主清单 {} 字节，子清单 {variant}", master.len());

        // 6) 子清单 + 首个分片
        let variant_url = if variant.starts_with("http") {
            variant.clone()
        } else {
            format!("{}/{}", play.trim_end_matches("/playlist.m3u8"), variant)
        };
        let (_, var) = get_media(&variant_url).await.expect("子清单");
        let var_text = String::from_utf8_lossy(&var).to_string();
        let seg = var_text
            .lines()
            .find(|l| !l.trim().is_empty() && !l.starts_with('#'))
            .expect("分片地址")
            .trim()
            .to_string();
        let seg_url = if seg.starts_with("http") {
            seg
        } else {
            let base = variant_url.rsplit_once('/').map(|(b, _)| b).unwrap_or("");
            format!("{base}/{seg}")
        };
        let (ctype, bytes) = get_media(&seg_url).await.expect("分片");
        assert!(bytes.len() > 10_000, "分片应有实际数据：{} 字节", bytes.len());
        println!("子清单 {} 分片 → {} 字节 {:?}", var.len(), bytes.len(), ctype);
    }
}
