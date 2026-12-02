/* 视频源（站点源）的数据模型与地址校验。
 *
 * 本期只有「站点源」：同一后台的内置主站与用户手动添加的镜像地址。
 * `kind` 预留 "plugin"，以后接入插件源时直接进同一个列表。
 * 校验与 Rust `net::normalize_base` 保持一致；Rust 是最终依据（保存/切换时仍会再校验）。 */

export type SourceEntry = {
  id: string;
  kind: "site";
  url: string;
  builtin: boolean;
  note: string;
  group: string;
  pinned: boolean;
  addedAt: number;
};
export type SourceCheck = { ok: boolean; ms: number; status?: number; error?: string; at: number };

export const NOTE_MAX = 20;
export const GROUP_MAX = 12;

/** 内置源。两个站是**两套不同的后端协议**（见 src-tauri/src/lines.rs）：
 *  - huangguoai.com：`/api/*` + `{status,data}`，多集短剧
 *  - theporny.com：`POST /js` + AES 信封，单片视频
 * `.ai` 2026-12-02 实测 /api 404，不内置。 */
export const BUILTIN_SOURCES: { url: string; note: string }[] = [
  { url: "https://huangguoai.com", note: "主站" },
  { url: "https://theporny.com", note: "thePorny" },
  { url: "https://missav123.com", note: "missav123" },
];

export const sourceId = (url: string) => `site:${url}`;

export function builtinEntries(now = Date.now()): SourceEntry[] {
  return BUILTIN_SOURCES.map((b, i) => ({
    id: sourceId(b.url), kind: "site", url: b.url, builtin: true, note: b.note, group: "", pinned: false, addedAt: now + i,
  }));
}

const clip = (s: unknown, n: number) => (typeof s === "string" ? Array.from(s.trim()).slice(0, n).join("") : "");

/** 读取持久化列表：去掉坏条目、补齐内置条目、内置地址不可被改写。 */
export function normalizeSources(raw: unknown): SourceEntry[] {
  const out: SourceEntry[] = [];
  const seen = new Set<string>();
  const builtinUrls = new Set(BUILTIN_SOURCES.map((b) => b.url));
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const it = item as Partial<SourceEntry> | null;
      if (!it || it.kind !== "site" || typeof it.url !== "string") continue;
      const v = validateSourceUrl(it.url);
      if (!v.ok || seen.has(v.url)) continue;
      const builtin = builtinUrls.has(v.url);
      // 旧版本内置过、现在不再内置的地址（如 .ai）只有用户自己加过才保留
      if (it.builtin && !builtin) continue;
      seen.add(v.url);
      out.push({
        id: sourceId(v.url), kind: "site", url: v.url, builtin,
        note: clip(it.note, NOTE_MAX), group: clip(it.group, GROUP_MAX), pinned: !!it.pinned,
        addedAt: Number(it.addedAt) || Date.now(),
      });
    }
  }
  for (const b of builtinEntries()) if (!seen.has(b.url)) out.unshift(b);
  return out;
}

export function normalizeChecks(raw: unknown): Record<string, SourceCheck> {
  const out: Record<string, SourceCheck> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [url, c] of Object.entries(raw as Record<string, Partial<SourceCheck>>)) {
    if (!c || typeof c.ok !== "boolean") continue;
    out[url] = { ok: c.ok, ms: Number(c.ms) || 0, status: typeof c.status === "number" ? c.status : undefined, error: typeof c.error === "string" ? c.error.slice(0, 160) : undefined, at: Number(c.at) || 0 };
  }
  return out;
}

export type UrlCheck =
  | { ok: true; url: string }
  | { ok: false; error: string; fix?: string };

const PRIVATE_V4 = (h: string) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m;
};

/** 与 Rust normalize_base 对齐：仅 https、无认证/路径/参数/片段、拒绝 IP 与本机/内网名。 */
export function validateSourceUrl(raw: string, existing: string[] = []): UrlCheck {
  const text = raw.trim();
  if (!text) return { ok: false, error: "请输入地址" };
  if (!/^https:\/\//i.test(text)) return { ok: false, error: "仅支持 https:// 开头的地址" };
  let u: URL;
  try { u = new URL(text); } catch { return { ok: false, error: "地址格式不正确" }; }
  if (u.protocol !== "https:" || !u.hostname) return { ok: false, error: "地址格式不正确" };
  if (u.username || u.password) return { ok: false, error: "地址格式不正确" };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
    host.startsWith("[") || PRIVATE_V4(host) || !host.includes(".")
  ) {
    return { ok: false, error: "不支持内网或本机地址" };
  }
  const origin = `https://${host}${u.port && u.port !== "443" ? `:${u.port}` : ""}`;
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash || /[?#]/.test(text.replace(/^https:\/\/[^/]*/i, ""))) {
    return { ok: false, error: "只填写站点地址，不要带路径或参数", fix: origin };
  }
  if (existing.includes(origin)) return { ok: false, error: "该地址已在列表中" };
  return { ok: true, url: origin };
}

export const sourceName = (e: Pick<SourceEntry, "note" | "url">) => e.note || hostOfUrl(e.url);

/** 站点后端协议（与 Rust `lines::protocol_of` 同一套规则）。
 *  只用于展示与文案，真正分发在 Rust 侧；两边不一致时以 Rust 为准。 */
export type SiteProtocol = "hg" | "theporny" | "missav";

const THEPORNY_HOSTS = ["theporny.com", "madoumedia.org", "xchina.day", "xchina.tube"];
const MISSAV_HOSTS = ["missav123.com", "missav.com"];

export function protocolOf(url: string): SiteProtocol {
  const host = hostOfUrl(url).toLowerCase();
  if (host === "huangguoai.com") return "hg";
  if (THEPORNY_HOSTS.includes(host) || host.includes("theporny")) return "theporny";
  if (MISSAV_HOSTS.includes(host) || host.includes("missav")) return "missav";
  return "hg";
}

/** 协议短标签，列表里用 */
export const protocolLabelOf = (url: string) => {
  const p = protocolOf(url);
  return p === "theporny" ? "单片" : p === "missav" ? "单片" : "短剧";
};
export const hostOfUrl = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/** 「3 分钟前」式的相对时间 */
export function ago(at: number, now = Date.now()) {
  if (!at) return "";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

/** 列表分段：置顶 → 用户分组（首次出现顺序）→ 内置 → 未分组 */
export function groupSources(list: SourceEntry[]): { title: string; items: SourceEntry[] }[] {
  const pinned = list.filter((e) => e.pinned);
  const groups = new Map<string, SourceEntry[]>();
  const builtin: SourceEntry[] = [];
  const loose: SourceEntry[] = [];
  for (const e of list) {
    if (e.pinned) continue;
    if (e.group) { const g = groups.get(e.group) || []; g.push(e); groups.set(e.group, g); }
    else if (e.builtin) builtin.push(e);
    else loose.push(e);
  }
  const out: { title: string; items: SourceEntry[] }[] = [];
  if (pinned.length) out.push({ title: "置顶", items: pinned });
  for (const [title, items] of groups) out.push({ title, items });
  if (builtin.length) out.push({ title: "内置", items: builtin });
  if (loose.length) out.push({ title: "未分组", items: loose });
  return out;
}
