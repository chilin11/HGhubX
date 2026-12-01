import type { GradTemplate, MaskSpec, Rect, WmConfig, WmPreference } from "./types";
import { MAX_RECTS } from "./types";

/* 遮罩按素材指纹存 localStorage（设计 §5.1）：只存哈希，不存文件名或路径。 */

const LS_MASKS = "hghub_wm_masks_v1";
const LS_PREFS = "hghub_wm_prefs_v1";
const MAX_ENTRIES = 50;

/** 两路 FNV-1a 拼成 64 位，足够区分本机素材；只作为键，不用于安全目的。 */
export function fingerprint(name: string, size: number, durationSec: number): string {
  const s = `${name}\u0000${size}\u0000${Math.round(durationSec * 10)}`;
  let a = 0x811c9dc5, b = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ ((c * 31) & 0xffff), 0x01000193) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

const clamp01 = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0; };
const num = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

export function sanitizeRect(r: unknown): Rect | null {
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  const x = clamp01(o.x), y = clamp01(o.y);
  const w = Math.min(1 - x, clamp01(o.w)), h = Math.min(1 - y, clamp01(o.h));
  return w > 0.002 && h > 0.002 ? { x, y, w, h } : null;
}

function sanitizeTemplate(t: unknown): GradTemplate | undefined {
  if (!t || typeof t !== "object") return undefined;
  const o = t as Record<string, unknown>;
  const w = Math.round(Number(o.w)), h = Math.round(Number(o.h));
  if (!(w >= 4 && w <= 128 && h >= 4 && h <= 128) || !Array.isArray(o.data) || o.data.length !== w * h) return undefined;
  return { w, h, data: o.data.map((v) => num(v, 0, 255, 0)) };
}

const rects = (v: unknown) => (Array.isArray(v) ? v.map(sanitizeRect).filter((r): r is Rect => !!r).slice(0, MAX_RECTS) : []);

export function sanitizeMask(m: unknown): MaskSpec | null {
  if (!m || typeof m !== "object") return null;
  const o = m as Record<string, unknown>;
  const dilatePx = num(o.dilatePx, 0, 16, 2);
  const featherPx = num(o.featherPx, 0, 24, 3);
  if (o.kind === "fixed") {
    const ranges = Array.isArray(o.ranges)
      ? o.ranges.map((r) => ({ from: num((r as Record<string, unknown>)?.from, 0, 1e7, 0), to: num((r as Record<string, unknown>)?.to, 0, 1e7, 0) })).filter((r) => r.to > r.from)
      : undefined;
    return { kind: "fixed", rects: rects(o.rects), dilatePx, featherPx, ...(ranges && ranges.length ? { ranges } : {}) };
  }
  if (o.kind === "switching") {
    return { kind: "switching", candidates: rects(o.candidates), dilatePx, featherPx, holdFrames: Math.round(num(o.holdFrames, 1, 120, 6)), template: sanitizeTemplate(o.template) };
  }
  if (o.kind === "tracked") {
    const t = (o.template || {}) as Record<string, unknown>;
    const ref = sanitizeRect(t.ref);
    if (!ref) return null;
    return { kind: "tracked", template: { ref, atSeconds: num(t.atSeconds, 0, 1e7, 0), grad: sanitizeTemplate(t.grad) }, searchPx: Math.round(num(o.searchPx, 8, 160, 48)), dilatePx, featherPx };
  }
  return null;
}

export const defaultMask = (): MaskSpec => ({ kind: "fixed", rects: [], dilatePx: 2, featherPx: 3 });

type Entry = { mask: MaskSpec; at: number };

function readAll(): Record<string, Entry> {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_MASKS) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch { return {}; }
}

export function loadMask(fp: string): MaskSpec | null {
  const e = readAll()[fp];
  return e ? sanitizeMask(e.mask) : null;
}

export function saveMask(fp: string, mask: MaskSpec) {
  const all = readAll();
  all[fp] = { mask, at: Date.now() };
  const keys = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0));
  for (const k of keys.slice(MAX_ENTRIES)) delete all[k];
  try { localStorage.setItem(LS_MASKS, JSON.stringify(all)); } catch { /* 配额满时只放弃持久化 */ }
}

export function deleteMask(fp: string) {
  const all = readAll();
  delete all[fp];
  try { localStorage.setItem(LS_MASKS, JSON.stringify(all)); } catch { /* ignore */ }
}

export type WmPrefs = { preference: WmPreference; /** 已确认“我有权处理该素材”的指纹 */ acknowledged: string[] };

export function loadPrefs(): WmPrefs {
  try {
    const o = JSON.parse(localStorage.getItem(LS_PREFS) || "{}");
    const p = o.preference;
    return {
      preference: p === "quality" || p === "saver" ? p : "balanced",
      acknowledged: Array.isArray(o.acknowledged) ? o.acknowledged.filter((s: unknown) => typeof s === "string").slice(0, MAX_ENTRIES) : [],
    };
  } catch { return { preference: "balanced", acknowledged: [] }; }
}

export function savePrefs(p: WmPrefs) {
  try { localStorage.setItem(LS_PREFS, JSON.stringify({ preference: p.preference, acknowledged: p.acknowledged.slice(-MAX_ENTRIES) })); } catch { /* ignore */ }
}

/** 当前遮罩在某时刻实际生效的矩形（不含动态检测，动态部分在管线里算）。 */
export function maskHasRegions(cfg: WmConfig): boolean {
  const m = cfg.mask;
  if (m.kind === "fixed") return m.rects.length > 0;
  if (m.kind === "switching") return m.candidates.length > 0;
  return m.template.ref.w > 0 && m.template.ref.h > 0;
}
