//! missav123.com 适配层：**解析**（抓取在 [`crate::missav_http`]）。
//!
//! 这个站点没有 API，只能抓 HTML。抓取必须用 TLS 指纹模拟（Cloudflare 校验
//! JA3/JA4，普通 HTTP 客户端一律 403），实测对比见 [`crate::missav_http`] 顶部。
//!
//! 已实测的站点结构（2026-12）：
//!
//! - 列表/搜索：每页约 12 张卡，`class="thumbnail group"`，卡片内含
//!   `<a href="https://missav123.com/cn/<slug>">` 与
//!   `<img data-src="https://d.surrit.com/<slug>/cover-t.jpg">`。
//! - 分类页形如 `/dm635/cn/release?page=N`（`dm635` 是分站前缀，会变，所以先从
//!   首页解析真实路径）；分页上限 2000 页，可以一直往后翻。
//! - 搜索 `/cn/search/<关键词>?page=N`，中文关键词直接放路径里。
//! - 详情页 HTML 里**没有**明文 m3u8，但有 `<uuid>/seek/_0.jpg` 缩略图雪碧图
//!   地址，由它可以推出播放地址 `https://c.surrit.com/<uuid>/playlist.m3u8`。
//!   详情页里另有一处 packer 混淆的同义地址，两种都能解。

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Value};

/// 站点 origin（抓取与图片都按它拼）。
pub const ORIGIN: &str = "https://missav123.com";

/// 每页条目数的期望值。**不是保证**：实测同一分类第 1 页 12 条、第 2 页 10 条、
/// 第 3 页 12 条（站点会过滤掉部分条目）。所以判定「还有没有下一页」只能看
/// `pages`，不能看本页条数。
const PAGE_SIZE: usize = 12;

/// 站内路径白名单：必须以 `/` 开头，只含常见 URL 字符，禁止协议/主机。
pub fn sanitize_path(path: &str) -> Option<String> {
    let p = path.trim();
    if !p.starts_with('/') || p.starts_with("//") {
        return None;
    }
    if p.len() > 512 {
        return None;
    }
    // 禁止路径穿越：`/cn/../../x` 会逃出站内命名空间。
    // 逐段检查，`..` 与 `.` 一律拒绝（站内路径不需要它们）。
    if p.split('/').any(|seg| seg == ".." || seg == ".") {
        return None;
    }
    if p.contains('\\') {
        return None;
    }
    let ok = p.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || matches!(c, '/' | '?' | '&' | '=' | '-' | '_' | '.' | '%' | '+' | ':' | '~')
            // 中文关键词直接放在路径里（站点就是这么用的）
            || ('\u{4e00}'..='\u{9fff}').contains(&c)
    });
    if !ok {
        return None;
    }
    Some(p.to_string())
}

/* ───────────────────────── HTML 解析 ───────────────────────── */

fn re_list_card() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r#"class="thumbnail group""#).expect("thumbnail regex")
    });
    &RE
}

/// 抽 `<a href>` 与封面。
fn re_href() -> &'static Regex {
    static RE: Lazy<Regex> =
        Lazy::new(|| Regex::new(r#"<a href="https://missav123\.com/[a-z]{2}/([a-z0-9-]+)""#).expect("href"));
    &RE
}

fn re_cover() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r#"data-src="(https://d\.surrit\.com/[^"]+/cover-t\.jpg)""#).expect("cover")
    });
    &RE
}

fn re_duration() -> &'static Regex {
    // 时长在角标 span 里，前后可能带换行/缩进：
    //   <span class="… bg-gray-800 …">\n    3:43:10\n</span>
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r">\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*<").expect("duration")
    });
    &RE
}


fn re_sprite_uuid() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"c\.surrit\.com\\?/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\?/seek")
            .expect("sprite uuid")
    });
    &RE
}

fn re_title() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"<title>([^<]*)</title>").expect("title"));
    &RE
}

fn re_og_image() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r#"property="og:image"\s+content="([^"]*)""#).expect("og image")
    });
    &RE
}

/// 卡片标题：卡片块尾部 `<a class="text-second…" href="…/cn/<slug>">标题</a>`。
///
/// 站点列表页的 `<img alt="…">` 也带标题，但它属于封面图；这里取正文链接里的
/// 文本，与页面显示一致。
fn re_card_title() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r#"(?s)href="https://missav123\.com/[a-z]{2}/[a-z0-9\-_]+"\s*alt="[^"]*"\s*>\s*([^<]{1,400}?)\s*</a>"#)
            .expect("card title")
    });
    &RE
}

/// 详情页的类型标签：`href="…/cn/genres/<名称>"`，名称是 URL 编码的中文。
///
/// 页头导航里也有一个 `genres` 入口（`/cn/genres`，无子路径）和一条
/// `genres/VR` 的固定推荐位，后者是真标签，保留。
fn re_genre() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r#"href="https://missav123\.com/(?:dm\d+/)?[a-z]{2}/genres/([^"/]{1,40})""#)
            .expect("genre")
    });
    &RE
}

/// 详情页的女优：`href="…/cn/actresses/<名称>"`；排除 `actresses/ranking` 这类导航。
fn re_actress() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r#"href="https://missav123\.com/(?:dm\d+/)?[a-z]{2}/actresses/([^"/]{1,80})""#)
            .expect("actress")
    });
    &RE
}

/// URL 编码的路径段 → 可显示文本。
fn decode_segment(raw: &str) -> String {
    percent_encoding::percent_decode_str(raw)
        .decode_utf8_lossy()
        .to_string()
}

fn re_og_title() -> &'static Regex {
    static RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r#"property="og:title"\s+content="([^"]*)""#).expect("og title")
    });
    &RE
}

/// 卡片 → 前端 `VideoCard`。
///
/// `title` 是卡片正文里的完整标题；拿不到时退回编号（`DLDSS-576`），
/// 总比空白强。
fn to_card(slug: &str, cover: &str, duration: Option<&str>, title: Option<&str>) -> Value {
    let clean = title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| t.replace("&amp;", "&").replace("&quot;", "\"").replace("&#39;", "'"))
        .unwrap_or_else(|| slug.to_uppercase());
    json!({
        "id": slug,
        "title": clean,
        "cover": cover,
        "description": "",
        "tags": [],
        "score": 0,
        "episode_count": 1,
        "total_episodes": 1,
        "duration": duration.unwrap_or(""),
        "hot": 0,
        "like_count": 0,
        "collect_count": 0,
        "comment_count": 0,
        "is_finished": true,
        "is_original": 1,
        "created_at": "",
        "author": { "id": 0, "name": "" },
    })
}

/// 解析列表 / 搜索页 HTML。
///
/// 站点把每张卡放在 `class="thumbnail group"` 的块里，块内同时有 `<a href>` 和
/// 封面 `data-src`。按块切分比全局正则安全：不会把「导航链接」误当成卡片
/// （首页侧栏的 `/cn/vip`、`/cn/actresses` 等就是这种陷阱）。
pub fn parse_list(html: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    // 以卡片块开头切分，每段只看到下一个卡片块之前
    let mut offsets: Vec<usize> = re_list_card().find_iter(html).map(|m| m.start()).collect();
    offsets.push(html.len());

    for w in offsets.windows(2) {
        let block = &html[w[0]..w[1]];
        let Some(slug) = re_href().captures(block).map(|c| c[1].to_string()) else {
            continue;
        };
        let Some(cover) = re_cover().captures(block).map(|c| c[1].to_string()) else {
            continue;
        };
        if !seen.insert(slug.clone()) {
            continue;
        }
        // 时长在封面之后的角标 `<span class="… bg-gray-800 …">3:43:10</span>` 里。
        // 用「分:秒(:秒)」宽松匹配块内第一个时间串即可（卡片块内只有这一个）。
        let duration = re_duration()
            .captures_iter(block)
            .map(|c| c[1].to_string())
            .next();
        // 标题：块内正文链接的文本；没有就退回编号
        let title = re_card_title().captures(block).map(|c| c[1].to_string());
        out.push(to_card(&slug, &cover, duration.as_deref(), title.as_deref()));
    }

    // 兜底：有些页面结构（例如搜索结果）没有 `thumbnail group` 包裹，
    // 退回「有封面就收」的宽松匹配。
    if out.is_empty() {
        for cap in re_cover().captures_iter(html) {
            let cover = cap[1].to_string();
            // cover 形如 https://d.surrit.com/<slug>/cover-t.jpg
            let Some(slug) = cover
                .split("//d.surrit.com/")
                .nth(1)
                .and_then(|s| s.split('/').next())
                .map(str::to_string)
            else {
                continue;
            };
            if !seen.insert(slug.clone()) {
                continue;
            }
            out.push(to_card(&slug, &cover, None, None));
        }
    }

    out
}

/// 解析详情页 HTML → `Detail`。
///
/// 详情页没有 m3u8，只有雪碧图地址 `<uuid>/seek/_0.jpg`；由它推播放地址。
pub fn parse_detail(html: &str, slug: &str) -> Value {
    let title = re_og_title()
        .captures(html)
        .or_else(|| re_title().captures(html))
        .map(|c| c[1].trim().to_string())
        .unwrap_or_else(|| slug.to_uppercase());

    let cover = re_og_image()
        .captures(html)
        .map(|c| c[1].to_string())
        .unwrap_or_default();

    // 标签 = 类型 + 女优（站点没有单独的 tag 字段，这两类就是它的分类维度）。
    // 顺序按页面出现顺序，去重后最多 6 个，避免详情页标签条过长。
    let mut tags: Vec<String> = Vec::new();
    let mut push = |name: String| {
        let name = name.trim().to_string();
        if !name.is_empty() && !tags.iter().any(|t| *t == name) && tags.len() < 6 {
            tags.push(name);
        }
    };
    for cap in re_actress().captures_iter(html) {
        let raw = &cap[1];
        if raw.eq_ignore_ascii_case("ranking") {
            continue;
        }
        push(decode_segment(raw));
    }
    for cap in re_genre().captures_iter(html) {
        push(decode_segment(&cap[1]));
    }
    let tag_links: Vec<Value> = tags
        .iter()
        .map(|t| {
            let encoded: String =
                url::form_urlencoded::byte_serialize(t.as_bytes()).collect();
            json!({ "name": t, "url": format!("{ORIGIN}/cn/search/{encoded}") })
        })
        .collect();

    let uuid = re_sprite_uuid().captures(html).map(|c| c[1].to_string());

    let (video_url, m3u8s) = match &uuid {
        Some(u) => {
            let master = format!("https://c.surrit.com/{u}/playlist.m3u8");
            (master.clone(), json!([master]))
        }
        None => (String::new(), json!([])),
    };

    json!({
        "id": slug,
        "title": title,
        "description": "",
        "cover": cover,
        "tags": tags,
        "tag_links": tag_links,
        "score": 0,
        "episode_count": 1,
        "total_episodes": 1,
        "episodes": [{ "ep_num": 1, "title": title, "duration": 0, "status": 1 }],
        "counts": { "collect": 0, "comment": 0, "hot": 0, "like": 0 },
        "author": { "id": 0, "name": "", "is_following": false, "following": 0, "like_count": 0 },
        "interaction": { "collected": false, "liked": false },
        "video_url": video_url,
        "streams": { "main": video_url },
        "m3u8s": m3u8s,
        "is_finished": true,
        "is_original": 1,
        "video_type": 1,
        "duration": 0,
    })
}

/// 解析分页信息：站点返回 `page=N` 链接，最大页码就是总页数（上限 2000）。
pub fn parse_pages(html: &str) -> u32 {
    static RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"page=(\d+)").expect("page"));
    RE.captures_iter(html)
        .filter_map(|c| c[1].parse::<u32>().ok())
        .max()
        .unwrap_or(1)
}

/* ───────────────────────── 路径构造 ───────────────────────── */

/// 首页（每次打开都会变，所以每次重新抓，不做长缓存）。
pub const HOME_PATH: &str = "/cn/";

/// 站点的主要分类。`dm635` 之类的分站前缀会变，这里只保留路径尾部，
/// 由 [`category_path`] 在抓到的首页 HTML 里解析当前前缀。
pub const CATEGORIES: [(&str, &str, &str); 6] = [
    ("release", "新作上市", "release"),
    ("new", "最近更新", "new"),
    ("chinese-subtitle", "中文字幕", "chinese-subtitle"),
    ("uncensored-leak", "无码流出", "uncensored-leak"),
    ("actresses", "女优", "actresses"),
    ("genres", "类别", "genres"),
];

/// 这两类是**两级**的：`/cn/actresses` 与 `/cn/genres` 只是目录页，
/// 页面里没有任何视频卡（实测 0 张），必须再点进 `/cn/actresses/<名称>`、
/// `/cn/genres/<名称>` 才是视频列表（实测 12 张）。前端据此决定点开后
/// 先列条目还是直接列视频。
pub fn is_directory(tail: &str) -> bool {
    matches!(tail, "actresses" | "genres")
}

/// 目录页（`/cn/actresses`、`/cn/genres`）里的条目 → 前端可点的分类项。
///
/// 条目形如 `<a href="https://missav123.com/cn/genres/%E9%AB%98%E6%B8%85">高清</a>`，
/// 名称是 URL 编码的中文。导航项（`ranking`、`VR` 之外的分区入口）要排除。
pub fn parse_directory(html: &str, tail: &str) -> Vec<(String, String)> {
    /* 条目形如 `https://missav123.com/dm289/cn/actresses/<URL 编码名称>`：
     * 每个条目**各自带一个** `dmNNN` 前缀（互不相同，所以不能统一拼）。
     * 目录页里还有分页/排序链接（`?sort=videos`、`?page=2`）和导航项
     * （`ranking`），用 `[^"/?#]` 与下面的 ranking 过滤一并排掉。 */
    let pattern = format!(
        "href=\"https://missav123\\.com/(?:dm\\d+/)?[a-z]{{2}}/{}/{}",
        regex::escape(tail),
        r#"([^"/?#]{1,80})"#
    );
    let Ok(re) = Regex::new(&pattern) else {
        return Vec::new();
    };
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for cap in re.captures_iter(html) {
        let raw = &cap[1];
        if raw.eq_ignore_ascii_case("ranking") {
            continue;
        }
        let name = decode_segment(raw);
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        // 保留该条目自己的 dm 前缀：拼路径时要用
        let full = cap.get(0).map(|m| m.as_str()).unwrap_or_default();
        let prefix = full
            .split("missav123.com/")
            .nth(1)
            .and_then(|s| s.split('/').next())
            .unwrap_or_default()
            .to_string();
        let id = if prefix.starts_with("dm") {
            format!("{prefix}/{raw}")
        } else {
            raw.to_string()
        };
        out.push((id, name));
    }
    out
}

/// 目录条目 → 视频列表路径。
///
/// 条目 id 有两种形态：
/// - `dm289/<URL 编码名称>`（女优 / 类别，每条各自带分站前缀）；
/// - `<URL 编码名称>`（没有前缀时的兜底）。
pub fn directory_path(tail: &str, item: &str) -> Option<String> {
    if !is_directory(tail) {
        return None;
    }
    let item = item.trim().trim_start_matches('/');
    let safe = sanitize_path(&format!("/{item}"))?;
    Some(if item.starts_with("dm") {
        // `/dm289/<lang>/actresses/<名称>`：语言段夹在中间
        let mut parts = safe.trim_start_matches('/').splitn(2, '/');
        let prefix = parts.next().unwrap_or_default();
        let rest = parts.next().unwrap_or_default();
        format!("/{prefix}/cn/{tail}/{rest}")
    } else {
        format!("/cn/{tail}{safe}")
    })
}

/// 从首页 HTML 里找出分类的真实路径（含 `dmNNN` 前缀）。
///
/// 站点把分类入口写成 `https://missav123.com/dm635/cn/release`，
/// 前缀每次改版可能变，所以不能写死。
pub fn category_path(home_html: &str, tail: &str) -> Option<String> {
    // 带 `dmNNN` 前缀的（release / new / …）
    let with_prefix = format!(r#"/dm\d+/[a-z]{{2}}/{}(?:"|/)"#, regex::escape(tail));
    if let Ok(re) = Regex::new(&with_prefix) {
        if let Some(found) = re.find(home_html) {
            return Some(
                found
                    .as_str()
                    .trim_end_matches('"')
                    .trim_end_matches('/')
                    .to_string(),
            );
        }
    }
    // 目录页（actresses / genres）在首页是**不带**前缀的 `/cn/actresses`。
    // 少了这条兜底，这两个分类会直接报「站点上找不到分类」——用户看到的
    // 就是「女优和类别打不开」。
    let bare = format!(r#"/[a-z]{{2}}/{}(?:"|/|$)"#, regex::escape(tail));
    let re = Regex::new(&bare).ok()?;
    let found = re.find(home_html)?.as_str();
    Some(
        found
            .trim_end_matches('"')
            .trim_end_matches('/')
            .to_string(),
    )
}

/// 搜索路径（关键词直接放路径，站点支持中文）。
pub fn search_path(keyword: &str, page: u32) -> String {
    let encoded: String = url::form_urlencoded::byte_serialize(keyword.trim().as_bytes()).collect();
    format!("/cn/search/{encoded}?page={page}")
}

/// 列表 / 搜索统一分页路径。
pub fn page_path(base: &str, page: u32) -> String {
    let p = page.max(1);
    if base.contains('?') {
        format!("{base}&page={p}")
    } else {
        format!("{base}?page={p}")
    }
}

/// 详情路径。
pub fn detail_path(slug: &str) -> Option<String> {
    let slug = slug.trim();
    let ok = !slug.is_empty()
        && slug.len() <= 120
        && slug
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !ok {
        return None;
    }
    Some(format!("/cn/{slug}"))
}

/// 列表 HTML → 前端分页结构。
pub fn list_response(html: &str, page: u32) -> Value {
    let items = parse_list(html);
    let empty = items.is_empty();
    let pages = parse_pages(html);
    json!({
        "items": items,
        "pagination": {
            "page": page,
            "pages": if empty { page } else { pages.max(page) },
            "size": PAGE_SIZE,
            "total": 0,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 真实列表页片段（2026-12 抓取）：卡片块 + 侧栏干扰链接。
    const LIST_HTML: &str = r#"
<nav><a href="https://missav123.com/cn/vip">升级 VIP</a>
<a href="https://missav123.com/dm278/cn/chinese-subtitle">中文字幕</a></nav>
<div class="thumbnail group">
  <div class="relative"><a href="https://missav123.com/cn/dldss-576" alt="dldss-576">
    <video data-src="https://d.surrit.com/dldss-576/preview.mp4"></video>
    <img class="lozad w-full" data-src="https://d.surrit.com/dldss-576/cover-t.jpg" alt="长崎雪音">
  </a><span>3:43:10</span></div>
</div>
<div class="thumbnail group">
  <div class="relative"><a href="https://missav123.com/cn/instv-743" alt="instv-743">
    <img class="lozad w-full" data-src="https://d.surrit.com/instv-743/cover-t.jpg" alt="H罩杯">
  </a><span>1:22:55</span></div>
</div>
<div class="pager"><a href="?page=2">2</a><a href="?page=3">3</a><a href="?page=2000">2000</a></div>
"#;

    #[test]
    fn list_parsing_skips_nav_links_and_keeps_cards() {
        let items = parse_list(LIST_HTML);
        assert_eq!(items.len(), 2, "只应解析出 2 张真卡片");
        assert_eq!(items[0]["id"], "dldss-576");
        assert_eq!(items[1]["id"], "instv-743");
        // 侧栏的 /cn/vip、chinese-subtitle 不能被当成卡片
        for it in &items {
            let id = it["id"].as_str().unwrap();
            assert!(id != "vip" && id != "chinese-subtitle", "侧栏链接混进来了：{id}");
        }
        assert_eq!(items[0]["cover"], "https://d.surrit.com/dldss-576/cover-t.jpg");
        assert_eq!(items[0]["duration"], "3:43:10", "时长应解析出来");
        assert_eq!(items[0]["episode_count"], 1, "单片站点恒 1 集");
    }

    #[test]
    fn pages_use_the_largest_page_link() {
        assert_eq!(parse_pages(LIST_HTML), 2000);
        assert_eq!(parse_pages("<html>no pager</html>"), 1);
    }

    /// 详情页：m3u8 由雪碧图 uuid 推出来。
    #[test]
    fn detail_derives_playlist_from_sprite_uuid() {
        let html = r#"
<title>SIRO-5778 美丽又有才华</title>
<meta property="og:image" content="https://d.surrit.com/siro-5778/cover-n.jpg">
<meta property="og:title" content="SIRO-5778 美丽又有才华">
<script>urls: ["https:\/\/c.surrit.com\/b67bc45a-13e8-4074-a5a8-9b08d98bc3ad\/seek\/_0.jpg"]</script>
"#;
        let d = parse_detail(html, "siro-5778");
        assert_eq!(d["id"], "siro-5778");
        assert_eq!(d["cover"], "https://d.surrit.com/siro-5778/cover-n.jpg");
        assert_eq!(
            d["video_url"],
            "https://c.surrit.com/b67bc45a-13e8-4074-a5a8-9b08d98bc3ad/playlist.m3u8"
        );
        assert_eq!(d["episode_count"], 1);
        assert_eq!(d["m3u8s"].as_array().unwrap().len(), 1);
    }

    /// 没有雪碧图时不能编一个假地址出来。
    #[test]
    fn detail_without_sprite_has_no_playlist() {
        let d = parse_detail("<title>x</title>", "abc-123");
        assert_eq!(d["video_url"], "", "没 uuid 就不能给播放地址");
        assert_eq!(d["m3u8s"].as_array().unwrap().len(), 0);
    }

    /// 分类路径要从首页里解析出当前的 `dmNNN` 前缀。
    #[test]
    fn category_path_follows_the_dm_prefix() {
        let home = r#"<a href="https://missav123.com/dm635/cn/release">新作上市</a>
                      <a href="https://missav123.com/dm817/cn/uncensored-leak">无码流出</a>"#;
        assert_eq!(
            category_path(home, "release").as_deref(),
            Some("/dm635/cn/release")
        );
        assert_eq!(
            category_path(home, "uncensored-leak").as_deref(),
            Some("/dm817/cn/uncensored-leak")
        );
        assert!(category_path(home, "not-a-category").is_none());
    }

    #[test]
    fn search_path_keeps_chinese_keywords() {
        assert_eq!(search_path("巨乳", 2), "/cn/search/%E5%B7%A8%E4%B9%B3?page=2");
        assert_eq!(search_path("SIRO", 1), "/cn/search/SIRO?page=1");
    }

    #[test]
    fn page_path_appends_or_merges_query() {
        assert_eq!(page_path("/dm635/cn/release", 3), "/dm635/cn/release?page=3");
        assert_eq!(page_path("/cn/search/x?page=1", 3), "/cn/search/x?page=1&page=3");
        assert_eq!(page_path("/cn/x", 0), "/cn/x?page=1", "页码下限是 1");
    }

    /// 站内路径白名单：抓取只允许站内相对路径，不能变成任意地址代理。
    #[test]
    fn sanitize_path_rejects_offsite_paths() {
        assert!(sanitize_path("/cn/siro-5778").is_some());
        assert!(sanitize_path("/cn/search/%E5%B7%A8%E4%B9%B3?page=2").is_some());
        for bad in [
            "https://evil.example/x",
            "//evil.example/x",
            "/cn/../../etc",
            "javascript:alert(1)",
            "",
            "/a b",
        ] {
            assert!(sanitize_path(bad).is_none(), "应拒绝：{bad}");
        }
        // 合法路径原样返回（调用方据此拼 ORIGIN）
        assert_eq!(sanitize_path("/cn/siro-5778").as_deref(), Some("/cn/siro-5778"));
        // 非法输入一律 None，绝不会被拼进请求地址
        assert!(sanitize_path("https://evil.example/x").is_none());
    }

    /// 卡片标题必须来自卡片正文，不能只剩编号。
    #[test]
    fn card_titles_come_from_the_card_body() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("testdata/missav-release.html");
        let Ok(html) = std::fs::read_to_string(&path) else {
            return;
        };
        let items = parse_list(&html);
        assert!(!items.is_empty(), "真实分类页应解析出卡片");
        let titled = items
            .iter()
            .filter(|c| {
                let t = c["title"].as_str().unwrap_or("");
                let id = c["id"].as_str().unwrap_or("");
                t != id.to_uppercase() && t.chars().count() > 6
            })
            .count();
        assert!(
            titled * 2 >= items.len(),
            "至少一半卡片应有真实标题，实际 {titled}/{}",
            items.len()
        );
        // 标题里不能残留 HTML 实体或标签
        for c in &items {
            let t = c["title"].as_str().unwrap_or("");
            assert!(!t.contains('<'), "标题不该含标签：{t}");
            assert!(!t.contains("&amp;"), "实体应已解码：{t}");
        }
    }

    /// 详情页要带出类型 / 女优标签，且不能把导航项（`actresses/ranking`）当标签。
    #[test]
    fn detail_tags_come_from_genres_and_actresses() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("testdata/missav-detail.html");
        let Ok(html) = std::fs::read_to_string(&path) else {
            return;
        };
        let d = parse_detail(&html, "siro-5778");
        let tags: Vec<&str> = d["tags"]
            .as_array()
            .expect("tags")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(!tags.is_empty(), "详情页应有标签");
        assert!(tags.len() <= 6, "标签最多 6 个，实际 {}", tags.len());
        // 导航项不能被当成标签
        assert!(
            !tags.iter().any(|t| t.eq_ignore_ascii_case("ranking")),
            "导航项 ranking 不该进标签：{tags:?}"
        );
        // 中文标签必须已解码，不能还是 %E7%BE%8E…
        assert!(
            !tags.iter().any(|t| t.contains('%')),
            "标签应已 URL 解码：{tags:?}"
        );
        assert_eq!(
            d["tag_links"].as_array().map(|a| a.len()),
            Some(tags.len()),
            "tag_links 应与 tags 一一对应"
        );
    }

    /// 目录页解析：只收真条目，排掉分页/排序链接与导航项。
    #[test]
    fn directory_parsing_skips_paging_and_nav() {
        let html = r#"
            <a href="https://missav123.com/cn/actresses/ranking">女优排行</a>
            <a href="https://missav123.com/cn/actresses?sort=videos">按视频</a>
            <a href="https://missav123.com/cn/actresses?page=2">2</a>
            <a href="https://missav123.com/dm289/cn/actresses/%E6%B3%A2%E5%A4%9A%E9%87%8E%E7%B5%90%E8%A1%A3">波多野结衣</a>
            <a href="https://missav123.com/dm6681/cn/actresses/%E5%A4%A7%E6%A7%BB%E3%81%B2%E3%81%B3%E3%81%8D">大槻ひびき</a>
        "#;
        let entries = parse_directory(html, "actresses");
        let names: Vec<&str> = entries.iter().map(|(_, n)| n.as_str()).collect();
        assert_eq!(names, vec!["波多野結衣", "大槻ひびき"], "应只留两个真条目");
        // 每条各自带自己的 dm 前缀
        assert_eq!(entries[0].0, "dm289/%E6%B3%A2%E5%A4%9A%E9%87%8E%E7%B5%90%E8%A1%A3");
        // 拼出来的路径必须是站点认的形态
        assert_eq!(
            directory_path("actresses", &entries[0].0).as_deref(),
            Some("/dm289/cn/actresses/%E6%B3%A2%E5%A4%9A%E9%87%8E%E7%B5%90%E8%A1%A3")
        );
    }

    #[test]
    fn detail_path_validates_slug() {
        assert_eq!(detail_path("siro-5778").as_deref(), Some("/cn/siro-5778"));
        for bad in ["", "a/b", "../x", "a b", &"x".repeat(200)] {
            assert!(detail_path(bad).is_none(), "应拒绝 slug：{bad}");
        }
    }

    /// 用**真实抓取的页面**验证解析器（不是构造的样例）。
    ///
    /// HTML 放在 `src-tauri/testdata/` 下；缺失时跳过，避免仓库不带大文件就跑挂。
    #[test]
    fn parses_real_release_page() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("testdata/missav-release.html");
        let Ok(html) = std::fs::read_to_string(&path) else {
            eprintln!("跳过：缺少 {}", path.display());
            return;
        };
        let items = parse_list(&html);
        assert_eq!(items.len(), 12, "真实分类页固定 12 张卡，实际 {}", items.len());
        // 侧栏链接绝不能混进结果
        for it in &items {
            let id = it["id"].as_str().unwrap();
            assert!(id != "vip" && id != "actresses" && id != "genres", "侧栏混入：{id}");
            assert!(!it["cover"].as_str().unwrap().is_empty(), "{id} 缺封面");
        }
        // 第一张卡的真实值（2026-12-02 抓取）
        assert_eq!(items[0]["id"], "dldss-576");
        assert_eq!(items[0]["duration"], "3:43:10", "时长必须解析出来");
        assert_eq!(parse_pages(&html), 2000, "分页上限");
    }

    /// 真实详情页：必须能从雪碧图 uuid 推出可用的 m3u8。
    #[test]
    fn parses_real_detail_page() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("testdata/missav-detail.html");
        let Ok(html) = std::fs::read_to_string(&path) else {
            eprintln!("跳过：缺少 {}", path.display());
            return;
        };
        let d = parse_detail(&html, "siro-5778");
        let url = d["video_url"].as_str().unwrap();
        assert!(url.starts_with("https://c.surrit.com/"), "播放地址应在 surrit CDN：{url}");
        assert!(url.ends_with("/playlist.m3u8"), "应是主清单：{url}");
        assert!(d["cover"].as_str().unwrap().contains("cover-n.jpg"));
        assert!(d["title"].as_str().unwrap().contains("SIRO-5778"));
    }

    /// 真实页面：第 2 页只有 10 条（站点会过滤），解析器不能假定每页 12 条。
    /// 「还有没有下一页」必须只看 `pages`，不能看本页条数。
    #[test]
    fn short_page_still_reports_next_page() {
        // 10 张卡的页面 + 分页控件仍写着 2000 页
        let mut html = String::new();
        for i in 0..10 {
            html.push_str(&format!(
                r#"<div class="thumbnail group"><a href="https://missav123.com/cn/vid-{i:03}">
                <img data-src="https://d.surrit.com/vid-{i:03}/cover-t.jpg"></a></div>"#
            ));
        }
        html.push_str(r#"<a href="?page=2000">2000</a>"#);
        let items = parse_list(&html);
        assert_eq!(items.len(), 10, "短页也要全部解析出来");
        assert_eq!(parse_pages(&html), 2000);
        let r = list_response(&html, 2);
        assert_eq!(r["pagination"]["pages"], 2000, "短页不能把 pages 报成 1，否则前端会提前停");
        assert_ne!(r["pagination"]["pages"], 2, "不能按本页条数推算页数");
    }

    /// 联网测试（默认跳过）：把真实抓取下来的 HTML 直接喂给解析器。
    ///
    /// 抓取本身需要 TLS 指纹模拟（见 [`crate::missav_http`]），这里不重复那部分；
    /// 用 `tools/missav-grab.mjs` 抓下来的页面验证「解析 → 前端结构」这一段。
    ///
    /// 手动跑：
    /// ```text
    /// node tools/missav-grab.mjs --out src-tauri/testdata/missav-live.html
    /// cargo test --lib missav::tests::live_snapshot -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "联网快照：需要先用 tools/missav-grab.mjs 抓一份 HTML"]
    fn live_snapshot_parses() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("testdata/missav-live.html");
        let html = std::fs::read_to_string(&path)
            .unwrap_or_else(|_| panic!("缺少 {}，先跑 tools/missav-grab.mjs", path.display()));
        let items = parse_list(&html);
        println!("解析出 {} 张卡，总页数 {}", items.len(), parse_pages(&html));
        assert!(!items.is_empty(), "真实页面应至少解析出一张卡");
        for it in &items {
            assert!(!it["id"].as_str().unwrap().is_empty());
            assert!(it["cover"].as_str().unwrap().starts_with("https://d.surrit.com/"));
        }
    }

    #[test]
    fn empty_list_reports_no_next_page() {
        let r = list_response("<html>nothing</html>", 5);
        assert_eq!(r["items"].as_array().unwrap().len(), 0);
        assert_eq!(r["pagination"]["pages"], 5, "空页要让前端停下");
    }
}
