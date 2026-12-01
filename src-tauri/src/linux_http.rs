//! Linux 桌面端的媒体通道：把 [`crate::media::handle`] 挂到一个只监听
//! 127.0.0.1 的 HTTP 服务上。
//!
//! 为什么需要它：Tauri 的自定义协议只对 WebView 自己的资源加载生效，而
//! WebKitGTK 的 `<video>` 是交给 GStreamer 播放的，GStreamer 只认 http/https/file
//! 这类常规 URI，直接给它 `hg://localhost` 打不开；同时 WebKitGTK 4.1 默认不提供
//! MediaSource，hls.js 也用不上。Linux 端的播放只能让 GStreamer 的 hlsdemux
//! 原生完成，而它需要一个真正可取的 HTTP 地址——就是这个服务。
//!
//! 端口固定，前端 `src/api.ts` 的 `LOCAL` 必须与 [`ORIGIN`] 一致。

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};

const MAX_HEADER_BYTES: u64 = 32 * 1024;
const MAX_CONNECTIONS: usize = 32;
static ACTIVE_CONNECTIONS: AtomicUsize = AtomicUsize::new(0);

struct ConnectionPermit;

impl Drop for ConnectionPermit {
    fn drop(&mut self) {
        ACTIVE_CONNECTIONS.fetch_sub(1, Ordering::Relaxed);
    }
}

/// 监听端口。前端硬编码同一个值，两边必须同时改。
pub const PORT: u16 = 17650;

/// 前端与 m3u8 分片改写共用的 origin。
pub const ORIGIN: &str = "http://127.0.0.1:17650";

/// 在后台线程里起服务。绑定失败只记日志（播放会退回自定义协议，大概率失败）。
pub fn start() {
    std::thread::spawn(|| {
        let listener = match TcpListener::bind(("127.0.0.1", PORT)) {
            Ok(listener) => listener,
            Err(err) => {
                eprintln!("[hg] 媒体端口 {PORT} 绑定失败：{err}");
                return;
            }
        };
        eprintln!("[hg] 媒体代理就绪：{ORIGIN}");
        for stream in listener.incoming().flatten() {
            if ACTIVE_CONNECTIONS
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |active| {
                    (active < MAX_CONNECTIONS).then_some(active + 1)
                })
                .is_err()
            {
                continue;
            }
            let permit = ConnectionPermit;
            let _ = std::thread::Builder::new().spawn(move || {
                let _permit = permit;
                if let Err(err) = serve(stream) {
                    eprintln!("[hg] 媒体请求失败：{err}");
                }
            });
        }
    });
}

fn serve(mut stream: TcpStream) -> std::io::Result<()> {
    let timeout = Some(std::time::Duration::from_secs(30));
    stream.set_read_timeout(timeout)?;
    stream.set_write_timeout(timeout)?;

    // Take 限制整段头部，避免 read_line 在缺少换行时无限增长。
    let mut reader = BufReader::new(stream.try_clone()?).take(MAX_HEADER_BYTES + 1);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }
    let mut size = request_line.len() as u64;
    let mut host = None;
    let mut origin = None;
    let mut referer = None;
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line)?;
        size += read as u64;
        if size > MAX_HEADER_BYTES {
            return write_plain(&mut stream, 431, "request headers too large");
        }
        if read == 0 || !line.ends_with("\r\n") {
            return write_plain(&mut stream, 400, "incomplete request headers");
        }
        if line == "\r\n" {
            break;
        }
        let Some((name, value)) = line[..line.len() - 2].split_once(':') else {
            return write_plain(&mut stream, 400, "invalid request header");
        };
        if tauri::http::header::HeaderName::from_bytes(name.as_bytes()).is_err()
            || tauri::http::HeaderValue::from_str(value.trim()).is_err()
        {
            return write_plain(&mut stream, 400, "invalid request header");
        }
        let slot = match name.to_ascii_lowercase().as_str() {
            "host" => Some(&mut host),
            "origin" => Some(&mut origin),
            "referer" => Some(&mut referer),
            _ => None,
        };
        if let Some(slot) = slot {
            if slot.replace(value.trim().to_string()).is_some() {
                return write_plain(&mut stream, 400, "duplicate security header");
            }
        }
    }

    let mut request = request_line.split_whitespace();
    let method = request.next().unwrap_or_default();
    let target = request.next().unwrap_or("/");
    if !request_line.ends_with("\r\n")
        || !matches!(request.next(), Some("HTTP/1.0" | "HTTP/1.1"))
        || request.next().is_some()
        || !target.starts_with('/')
        || target.starts_with("//")
    {
        return write_plain(&mut stream, 400, "invalid request line");
    }
    if method != "GET" && method != "HEAD" {
        return write_plain(&mut stream, 405, "method not allowed");
    }
    // 固定 Host 阻止 DNS rebinding；有网页来源时只接受应用前端。
    // GStreamer 原生请求通常没有 Origin/Referer，仍允许，但不授予通配 CORS。
    if host.as_deref() != Some("127.0.0.1:17650")
        || origin.as_deref().is_some_and(|value| !crate::allowed_frontend_origin(value))
        || referer.as_deref().is_some_and(|value| {
            !url::Url::parse(value).is_ok_and(|url| {
                let source = url.origin().ascii_serialization();
                source == ORIGIN || crate::allowed_frontend_origin(&source)
            })
        })
    {
        return write_plain(&mut stream, 403, "source denied");
    }

    let (path, query) = match target.split_once('?') {
        Some((path, query)) => (path, query),
        None => (target, ""),
    };

    let response = tauri::async_runtime::block_on(crate::media::handle(path, query, ORIGIN));
    let (parts, body) = response.into_parts();

    let mut head = String::with_capacity(320);
    head.push_str(&format!(
        "HTTP/1.1 {} {}\r\n",
        parts.status.as_u16(),
        parts.status.canonical_reason().unwrap_or("OK")
    ));
    head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    for (name, value) in parts.headers.iter() {
        if let Ok(value) = value.to_str() {
            head.push_str(&format!("{}: {}\r\n", name.as_str(), value));
        }
    }
    if let Some(origin) = origin {
        head.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\n"));
    }
    head.push_str("Vary: Origin\r\n");
    head.push_str("Connection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    if method != "HEAD" {
        stream.write_all(&body)?;
    }
    stream.flush()
}

fn write_plain(stream: &mut TcpStream, status: u16, message: &str) -> std::io::Result<()> {
    let reason = tauri::http::StatusCode::from_u16(status)
        .ok()
        .and_then(|code| code.canonical_reason())
        .unwrap_or("Error");
    let body = message.as_bytes();
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}
