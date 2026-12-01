import type { GradTemplate, Rect, TrackState } from "./types";

/* 移动水印的检测与跟踪（设计 §6.2）：降采样亮度 → 梯度幅值 → 归一化互相关。
 * 全部在 CPU 上对几十×几十像素的小图做，不需要模型；GPU 只负责把区域降采样回读。 */

export const THR_ON = 0.55;
export const THR_OFF = 0.35;
const LOST_AFTER = 3;

/** 模板尺寸：面积约 384 像素，单边 6–64。 */
export function templateSize(rect: Rect, videoW: number, videoH: number) {
  const wpx = Math.max(1, rect.w * videoW), hpx = Math.max(1, rect.h * videoH);
  const s = Math.min(1, Math.sqrt(384 / (wpx * hpx)));
  const clamp = (v: number) => Math.max(6, Math.min(64, Math.round(v)));
  return { tw: clamp(wpx * s), th: clamp(hpx * s) };
}

/** 跟踪搜索窗口的回读尺寸。templateSize() 对宽高分别夹限，细长水印的横、纵缩放比例不同，
 *  必须逐轴缩放，窗口里的水印才与模板同尺寸。 */
export function searchTileSize(win: Rect, ref: Rect, t: GradTemplate, videoW: number, videoH: number) {
  const sx = t.w / Math.max(1e-6, ref.w * videoW);
  const sy = t.h / Math.max(1e-6, ref.h * videoH);
  return {
    tw: Math.max(t.w, Math.round(win.w * videoW * sx)),
    th: Math.max(t.h, Math.round(win.h * videoH * sy)),
  };
}

/** 中心差分梯度幅值 |gx|+|gy|，边界一圈为 0。 */
export function gradient(lum: ArrayLike<number>, w: number, h: number): Float32Array {
  const g = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      g[i] = Math.abs(lum[i + 1] - lum[i - 1]) + Math.abs(lum[i + w] - lum[i - w]);
    }
  }
  return g;
}

/** 在窗口梯度图上滑动模板，返回最大归一化互相关（只用模板内部，避开边界差分）。 */
export function matchTemplate(win: Float32Array, ww: number, wh: number, t: GradTemplate) {
  const tw = t.w, th = t.h;
  let best = { score: -1, ox: 0, oy: 0, fx: 0, fy: 0 };
  if (ww < tw || wh < th) return best;
  // 模板零均值化
  let tm = 0, n = 0;
  for (let y = 1; y < th - 1; y++) for (let x = 1; x < tw - 1; x++) { tm += t.data[y * tw + x]; n++; }
  if (n === 0) return best;
  tm /= n;
  const tz = new Float32Array(tw * th);
  let tss = 0;
  for (let y = 1; y < th - 1; y++) for (let x = 1; x < tw - 1; x++) { const v = t.data[y * tw + x] - tm; tz[y * tw + x] = v; tss += v * v; }
  if (tss < 1e-6) return best;
  const nx = ww - tw + 1, ny = wh - th + 1;
  const scores = new Float32Array(nx * ny);
  for (let oy = 0; oy < ny; oy++) {
    for (let ox = 0; ox < nx; ox++) {
      let s = 0, sw = 0, sww = 0;
      for (let y = 1; y < th - 1; y++) {
        const row = (oy + y) * ww + ox, trow = y * tw;
        for (let x = 1; x < tw - 1; x++) {
          const v = win[row + x];
          s += v * tz[trow + x]; sw += v; sww += v * v;
        }
      }
      const varW = sww - (sw * sw) / n;
      const sc = varW > 1e-6 ? s / Math.sqrt(varW * tss) : 0;
      scores[oy * nx + ox] = sc;
      if (sc > best.score) best = { score: sc, ox, oy, fx: ox, fy: oy };
    }
  }
  // 抛物线亚像素细化
  const at = (x: number, y: number) => scores[y * nx + x];
  const { ox, oy } = best;
  if (ox > 0 && ox < nx - 1) {
    const l = at(ox - 1, oy), c = at(ox, oy), r = at(ox + 1, oy), d = l - 2 * c + r;
    if (d < 0) best.fx = ox + Math.max(-0.5, Math.min(0.5, (l - r) / (2 * d)));
  }
  if (oy > 0 && oy < ny - 1) {
    const u = at(ox, oy - 1), c = at(ox, oy), b = at(ox, oy + 1), d = u - 2 * c + b;
    if (d < 0) best.fy = oy + Math.max(-0.5, Math.min(0.5, (u - b) / (2 * d)));
  }
  return best;
}

export function toTemplate(lum: ArrayLike<number>, w: number, h: number): GradTemplate {
  const g = gradient(lum, w, h);
  let mx = 1;
  for (let i = 0; i < g.length; i++) if (g[i] > mx) mx = g[i];
  return { w, h, data: Array.from(g, (v) => Math.round((v / mx) * 255)) };
}

/** 用 2D 画布从当前帧采集模板（编辑时一次性调用，与 GL 管线无关）。
 * owned 素材是 blob: 同源地址，画布不会被污染；跨源会抛 SecurityError，由调用方提示。 */
export function captureTemplateFromVideo(video: HTMLVideoElement, rect: Rect): GradTemplate | null {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const { tw, th } = templateSize(rect, vw, vh);
  const c = document.createElement("canvas");
  c.width = tw; c.height = th;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(video, rect.x * vw, rect.y * vh, rect.w * vw, rect.h * vh, 0, 0, tw, th);
  const px = ctx.getImageData(0, 0, tw, th).data;
  const lum = new Float32Array(tw * th);
  for (let i = 0; i < lum.length; i++) lum[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  return toTemplate(lum, tw, th);
}

/** 区域向外扩 pad 个模板像素（归一化坐标，裁到画面内）。 */
export function padRect(r: Rect, t: GradTemplate, pad: number): Rect {
  const px = (r.w / t.w) * pad, py = (r.h / t.h) * pad;
  const x0 = Math.max(0, r.x - px), y0 = Math.max(0, r.y - py);
  const x1 = Math.min(1, r.x + r.w + px), y1 = Math.min(1, r.y + r.h + py);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* ---------- 位置轮换 ---------- */

export const SWITCH_PAD = 3;

/** 每个候选位置维护“在/不在”，带迟滞：分数 ≥ THR_ON 立即纳入，连续 holdFrames 次检测低于 THR_OFF 才移出。
 * 过渡期多个候选同时生效，宁可多补一块，也不让水印在新位置露出。 */
export class SwitchingDetector {
  private present: boolean[];
  private lowRun: number[];
  private seen = false;
  constructor(private count: number, private holdFrames: number) {
    this.present = new Array(count).fill(false);
    this.lowRun = new Array(count).fill(0);
  }
  update(scores: number[]) {
    this.seen = true;
    for (let i = 0; i < this.count; i++) {
      const s = scores[i] ?? 0;
      if (s >= THR_ON) { this.present[i] = true; this.lowRun[i] = 0; }
      else if (s < THR_OFF) { this.lowRun[i]++; if (this.lowRun[i] >= this.holdFrames) this.present[i] = false; }
      else this.lowRun[i] = 0;
    }
  }
  /** 尚未检测过（或没有模板）时全部候选都盖，保证不漏。 */
  active(): boolean[] { return this.seen ? this.present.slice() : new Array(this.count).fill(true); }
  reset() { this.seen = false; this.present.fill(false); this.lowRun.fill(0); }
}

/* ---------- 连续跟踪 ---------- */

export class Tracker {
  state: TrackState = "searching";
  pos: { x: number; y: number };
  private vel = { x: 0, y: 0 };
  private lastT = -1;
  private misses = 0;
  private sweep = 0;
  constructor(public ref: Rect, private searchPx: number) { this.pos = { x: ref.x, y: ref.y }; }

  predict(t: number): Rect {
    const dt = this.lastT >= 0 ? Math.max(0, Math.min(1, t - this.lastT)) : 0;
    const x = Math.min(1 - this.ref.w, Math.max(0, this.pos.x + this.vel.x * dt));
    const y = Math.min(1 - this.ref.h, Math.max(0, this.pos.y + this.vel.y * dt));
    return { x, y, w: this.ref.w, h: this.ref.h };
  }

  /** 本次检测应回读的搜索窗口（归一化）。丢失时按网格轮巡全画面。 */
  window(t: number, vw: number, vh: number): Rect {
    const sx = this.searchPx / vw, sy = this.searchPx / vh;
    let c = this.predict(t);
    if (this.state === "lost") {
      const stepX = Math.max(this.ref.w, 2 * sx), stepY = Math.max(this.ref.h, 2 * sy);
      const cols = Math.max(1, Math.ceil((1 - this.ref.w) / stepX) + 1), rows = Math.max(1, Math.ceil((1 - this.ref.h) / stepY) + 1);
      const k = this.sweep++ % (cols * rows);
      c = { x: Math.min(1 - this.ref.w, (k % cols) * stepX), y: Math.min(1 - this.ref.h, Math.floor(k / cols) * stepY), w: this.ref.w, h: this.ref.h };
    }
    const x0 = Math.max(0, c.x - sx), y0 = Math.max(0, c.y - sy);
    const x1 = Math.min(1, c.x + c.w + sx), y1 = Math.min(1, c.y + c.h + sy);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /** 用窗口内的最佳匹配更新位置。返回状态是否变化（供诊断事件）。 */
  update(t: number, win: Rect, m: { score: number; fx: number; fy: number }, tileW: number, tileH: number): boolean {
    const before = this.state;
    if (m.score >= THR_ON || (this.state === "locked" && m.score >= THR_OFF)) {
      const nx = win.x + (m.fx / tileW) * win.w, ny = win.y + (m.fy / tileH) * win.h;
      if (this.state === "locked" && this.lastT >= 0 && t > this.lastT) {
        const dt = t - this.lastT;
        this.vel.x = 0.5 * this.vel.x + 0.5 * ((nx - this.pos.x) / dt);
        this.vel.y = 0.5 * this.vel.y + 0.5 * ((ny - this.pos.y) / dt);
      } else { this.vel = { x: 0, y: 0 }; }
      this.pos = { x: nx, y: ny };
      this.lastT = t;
      this.misses = 0;
      this.state = "locked";
    } else {
      this.misses++;
      if (this.state !== "lost") this.state = this.misses >= LOST_AFTER ? "lost" : "searching";
    }
    return before !== this.state;
  }

  /** 生效遮罩：锁定或短暂搜索时按预测位置盖；判定丢失后直通不处理。 */
  activeRect(t: number): Rect | null { return this.state === "lost" ? null : this.predict(t); }

  /** seek 后速度与时间基准失效，保留位置重新搜索。 */
  reset() { this.vel = { x: 0, y: 0 }; this.lastT = -1; this.misses = 0; if (this.state === "locked") this.state = "searching"; }
}
