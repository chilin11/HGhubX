// 水印处理 L0 回归页（由 scripts/test-watermark.mjs 驱动）。
// 只用本地合成素材：画布绘制的背景 + 已知位置的水印，干净背景即真值。不访问网络、不调用 Tauri IPC。
// 证明的是着色器、检测/跟踪、功耗档位与 VideoSurface 集成在 Chromium 中的行为，不证明任何 Android 或 NPU 行为。
import { createRoot } from "react-dom/client";
import VideoSurface from "../src/components/VideoSurface";
import { AutoWatermarkSetting } from "../src/watermark/autoPlayback";
import { WatermarkPipeline } from "../src/watermark/shaderPipeline";
import {
  gradient, matchTemplate, padRect, searchTileSize, SwitchingDetector, SWITCH_PAD, THR_ON, templateSize, toTemplate, Tracker,
} from "../src/watermark/detect";
import { PowerGovernor, type WindowSample } from "../src/watermark/powerGovernor";
import { ownedUrlAllowed, watermarkEligible } from "../src/watermark/eligibility";
import { sanitizeMask } from "../src/watermark/maskStore";
import type { GradTemplate, Rect, WmConfig, WmStatus } from "../src/watermark/types";
import "../src/index.css";

type Check = { name: string; ok: boolean; info?: unknown };
type Api = {
  unit: () => Promise<Check[]>;
  mountVideo: () => Promise<Check[]>;
  compareScreenshot: (pngBase64: string, phase: "processed" | "after_loss") => Promise<Check[]>;
  loseContextWhilePaused: () => Promise<Check[]>;
  autoMissing: () => Promise<Check[]>;
};
declare global { interface Window { wm?: Api } }

const W = 320, H = 180;
const LOGO: Rect = { x: 0.72, y: 0.06, w: 0.22, h: 0.14 };
const mk = () => { const c = document.createElement("canvas"); c.width = W; c.height = H; return c; };
const ctx2d = (c: HTMLCanvasElement) => c.getContext("2d", { willReadFrequently: true })!;
const rgba = (c: HTMLCanvasElement) => ctx2d(c).getImageData(0, 0, W, H).data;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function background(ctx: CanvasRenderingContext2D) {
  const img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    img.data[i] = 60 + 120 * (x / W) + 20 * Math.sin(y / 9);
    img.data[i + 1] = 50 + 100 * (y / H) + 15 * Math.cos(x / 13);
    img.data[i + 2] = 110 + 40 * Math.sin((x + y) / 21);
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
/** 带结构的背景，避免平坦背景让互相关失去意义。 */
function textured(ctx: CanvasRenderingContext2D) {
  background(ctx);
  for (let k = 0; k < 140; k++) {
    ctx.fillStyle = `rgba(${(k * 37) % 255},${(k * 71) % 255},${(k * 13) % 255},0.35)`;
    ctx.fillRect((k * 97) % W, (k * 53) % H, 3 + (k % 5), 3 + (k % 4));
  }
}
function logo(ctx: CanvasRenderingContext2D, r: Rect) {
  const x = r.x * W, y = r.y * H, w = r.w * W, h = r.h * H;
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.fillRect(x + 2, y + 2, w - 4, 3);
  ctx.fillRect(x + 2, y + h - 5, w - 4, 3);
  ctx.fillRect(x + 2, y + 2, 3, h - 4);
  ctx.fillRect(x + w * 0.45, y + 2, 3, h - 4);
  ctx.beginPath(); ctx.arc(x + w * 0.75, y + h / 2, h * 0.28, 0, Math.PI * 2); ctx.fill();
}
/** 细长水印（类似底部滚动字幕条）：不等距竖条，高度只有几像素。 */
function slimLogo(ctx: CanvasRenderingContext2D, r: Rect) {
  const x = r.x * W, y = r.y * H, w = r.w * W, h = r.h * H;
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  let px = x + 2;
  for (let k = 0; px < x + w - 3; k++) {
    const bw = 1 + (k * 7) % 3;
    ctx.fillRect(px, y + 1, bw, h - 2);
    px += bw + 2 + (k * 5) % 4;
  }
}

function psnr(a: ArrayLike<number>, b: ArrayLike<number>, r: Rect, bFlipY = false) {
  let se = 0, n = 0;
  for (let y = Math.ceil(r.y * H); y < Math.floor((r.y + r.h) * H); y++) for (let x = Math.ceil(r.x * W); x < Math.floor((r.x + r.w) * W); x++) {
    const ia = (y * W + x) * 4, ib = ((bFlipY ? H - 1 - y : y) * W + x) * 4;
    for (let c = 0; c < 3; c++) { const d = a[ia + c] - b[ib + c]; se += d * d; n++; }
  }
  return 10 * Math.log10((255 * 255) / Math.max(1e-9, se / n));
}
const iou = (a: Rect, b: Rect) => {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (ix * iy) / (a.w * a.h + b.w * b.h - ix * iy);
};
const r3 = (v: number) => Math.round(v * 1000) / 1000;

type TileSizer = (win: Rect, ref: Rect, t: GradTemplate) => { tw: number; th: number };
const perAxis: TileSizer = (win, ref, t) => searchTileSize(win, ref, t, W, H);
/** 审查前的写法：宽高共用横向比例。只作对照记录，不作为断言。 */
const uniformWidthScale: TileSizer = (win, ref, t) => {
  const s = t.w / (ref.w * W);
  return { tw: Math.max(t.w, Math.round(win.w * W * s)), th: Math.max(t.h, Math.round(win.h * H * s)) };
};

/** 用管线回读 + 与 hook 相同的跟踪步骤跑一段运动序列，返回最终状态与 IoU。 */
function runTracking(pipe: WatermarkPipeline, ref: Rect, draw: (ctx: CanvasRenderingContext2D, r: Rect) => void,
  move: (k: number) => Rect, frames: number, sizer: TileSizer) {
  const fr = mk(); const fx = ctx2d(fr);
  textured(fx); draw(fx, ref);
  const { tw, th } = templateSize(ref, W, H);
  pipe.upload(fr, W, H);
  const [tl] = pipe.probe([{ rect: ref, w: tw, h: th }]);
  const tmpl = toTemplate(tl, tw, th);
  const tr = new Tracker(ref, 24);
  let last = 0, min = 1;
  for (let k = 1; k <= frames; k++) {
    const t = k / 30, truth = move(k);
    textured(fx); draw(fx, truth);
    pipe.upload(fr, W, H);
    const win = tr.window(t, W, H);
    const s = sizer(win, ref, tmpl);
    const [l] = pipe.probe([{ rect: win, w: s.tw, h: s.th }]);
    tr.update(t, win, matchTemplate(gradient(l, s.tw, s.th), s.tw, s.th, tmpl), s.tw, s.th);
    const a = tr.activeRect(t);
    last = a ? iou(a, truth) : 0;
    min = Math.min(min, last);
  }
  return { tr, tmpl, fr, fx, finalIou: r3(last), minIou: r3(min) };
}

const sample = (p: Partial<WindowSample> & { now: number }): WindowSample =>
  ({ frames: 30, skipped: 0, cpuP95Ms: 2, frameIntervalMs: 33, windowMs: 1000, ...p });

async function unit(): Promise<Check[]> {
  const out: Check[] = [];
  const check = (name: string, ok: boolean, info?: unknown) => out.push({ name, ok, info });

  check("eligibility", watermarkEligible("owned") && !watermarkEligible("upstream") && !watermarkEligible(undefined)
    && ownedUrlAllowed("blob:http://x/1") && !ownedUrlAllowed("http://hg.localhost/seg?u=abc"));
  const sm = sanitizeMask({ kind: "fixed", rects: [{ x: -1, y: 0.5, w: 9, h: 0.2 }, { x: 0, y: 0, w: 0, h: 0 }] });
  check("sanitize_mask", sm?.kind === "fixed" && sm.rects.length === 1 && sm.rects[0].x === 0 && sm.rects[0].w === 1, sm);

  const clean = mk(); background(ctx2d(clean));
  const marked = mk(); background(ctx2d(marked)); logo(ctx2d(marked), LOGO);
  const pipe = WatermarkPipeline.create(mk());
  check("webgl2_available", !!pipe);
  if (!pipe) return out;
  try {
    pipe.upload(marked, W, H); pipe.setOutputSize(W, H);
    pipe.render([LOGO], { dilatePx: 2, featherPx: 3, temporal: false });
    const o = pipe.readOutputPixels();
    const C = rgba(clean), M = rgba(marked);
    const pRaw = psnr(C, M, LOGO), pOut = psnr(C, o, LOGO, true);
    check("fixed_fill_improves_psnr", pOut > pRaw + 6, { raw_db: r3(pRaw), processed_db: r3(pOut) });
    let maxOutside = 0; const pad = 2 + 3 + 2;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (x >= LOGO.x * W - pad && x <= (LOGO.x + LOGO.w) * W + pad && y >= LOGO.y * H - pad && y <= (LOGO.y + LOGO.h) * H + pad) continue;
      const i = (y * W + x) * 4, j = ((H - 1 - y) * W + x) * 4;
      for (let c = 0; c < 3; c++) maxOutside = Math.max(maxOutside, Math.abs(M[i + c] - o[j + c]));
    }
    check("outside_mask_passthrough", maxOutside <= 1, { max_abs_diff: maxOutside });
    pipe.render([], { dilatePx: 2, featherPx: 3, temporal: false });
    check("empty_mask_passthrough", psnr(M, pipe.readOutputPixels(), { x: 0, y: 0, w: 1, h: 1 }, true) > 50);
    pipe.render([LOGO], { dilatePx: 2, featherPx: 3, temporal: true });
    pipe.render([LOGO], { dilatePx: 2, featherPx: 3, temporal: true });
    const pT = psnr(C, pipe.readOutputPixels(), LOGO, true);
    check("temporal_path", pT > pRaw + 6, { processed_db: r3(pT) });

    // 位置轮换：模板取自候选 0，当前帧水印在候选 2
    const cands: Rect[] = [{ x: 0.04, y: 0.06, w: 0.22, h: 0.14 }, LOGO, { x: 0.72, y: 0.78, w: 0.22, h: 0.14 }];
    const f0 = mk(); textured(ctx2d(f0)); logo(ctx2d(f0), cands[0]);
    const ts = templateSize(cands[0], W, H);
    pipe.upload(f0, W, H);
    const tmpl = toTemplate(pipe.probe([{ rect: cands[0], w: ts.tw, h: ts.th }])[0], ts.tw, ts.th);
    const f2 = mk(); textured(ctx2d(f2)); logo(ctx2d(f2), cands[2]);
    pipe.upload(f2, W, H);
    const regions = cands.map((c) => ({ rect: padRect(c, tmpl, SWITCH_PAD), w: tmpl.w + 2 * SWITCH_PAD, h: tmpl.h + 2 * SWITCH_PAD }));
    const scores = pipe.probe(regions).map((l, i) => matchTemplate(gradient(l, regions[i].w, regions[i].h), regions[i].w, regions[i].h, tmpl).score);
    const det = new SwitchingDetector(3, 2);
    det.update(scores);
    const act = det.active();
    check("switching_detects_position", act[2] && !act[0] && !act[1] && scores[2] >= THR_ON, { scores: scores.map(r3), active: act });

    // 跟踪：常规比例水印
    const ref: Rect = { x: 0.1, y: 0.2, w: 0.2, h: 0.13 };
    const normal = runTracking(pipe, ref, logo, (k) => ({ ...ref, x: ref.x + 0.012 * k, y: ref.y + 0.006 * k }), 40, perAxis);
    check("tracking_follows_motion", normal.tr.state === "locked" && normal.finalIou >= 0.8, { state: normal.tr.state, final_iou: normal.finalIou, min_iou: normal.minIou });
    for (let k = 41; k <= 46; k++) {
      textured(normal.fx); pipe.upload(normal.fr, W, H);
      const win = normal.tr.window(k / 30, W, H);
      const s = perAxis(win, ref, normal.tmpl);
      const [l] = pipe.probe([{ rect: win, w: s.tw, h: s.th }]);
      normal.tr.update(k / 30, win, matchTemplate(gradient(l, s.tw, s.th), s.tw, s.th, normal.tmpl), s.tw, s.th);
    }
    check("tracking_lost_passthrough", normal.tr.state === "lost" && normal.tr.activeRect(2) === null, { state: normal.tr.state });

    // 跟踪：细长水印（256×7 像素 → 模板 64×6，横纵缩放比例不同，审查第 1 项）
    const slim: Rect = { x: 0.05, y: 0.3, w: 0.8, h: 0.04 };
    const st = templateSize(slim, W, H);
    const win0: Rect = { x: 0, y: 0.1, w: 0.95, h: 0.4 };
    const tile = searchTileSize(win0, slim, { w: st.tw, h: st.th, data: [] }, W, H);
    const sx = st.tw / (slim.w * W), sy = st.th / (slim.h * H);
    check("search_tile_scaled_per_axis",
      Math.abs(tile.tw - Math.round(win0.w * W * sx)) <= 1 && Math.abs(tile.th - Math.round(win0.h * H * sy)) <= 1 && Math.abs(sx - sy) > 0.2,
      { template: [st.tw, st.th], scale_x: r3(sx), scale_y: r3(sy), tile });
    const slimMove = (k: number): Rect => ({ ...slim, x: slim.x + 0.002 * k, y: slim.y + 0.004 * k });
    const slimRun = runTracking(pipe, slim, slimLogo, slimMove, 30, perAxis);
    const slimOld = runTracking(pipe, slim, slimLogo, slimMove, 30, uniformWidthScale);
    check("tracking_slim_watermark", slimRun.tr.state === "locked" && slimRun.finalIou >= 0.7,
      { state: slimRun.tr.state, final_iou: slimRun.finalIou, min_iou: slimRun.minIou, reference_uniform_scale: { state: slimOld.tr.state, final_iou: slimOld.finalIou } });
  } finally { pipe.dispose(); }

  // 功耗档位（审查第 3、4 项）
  const g1 = new PowerGovernor("quality", 0);
  const severe = g1.sample(sample({ frames: 5, skipped: 25, now: 1000 }));
  const g2 = new PowerGovernor("quality", 0);
  const slow = g2.sample(sample({ frames: 4, skipped: 0, cpuP95Ms: 40, now: 1000 }));
  const g3 = new PowerGovernor("quality", 0);
  const noSignal = g3.sample(sample({ frames: 1, skipped: 1, windowMs: 1000, now: 1000 })) || g3.sample(sample({ frames: 30, skipped: 10, windowMs: 200, now: 1200 }));
  check("governor_downgrades_at_low_processed_fps", severe && g1.preset.name === "balanced" && g1.reason === "frames_skipped"
    && slow && g2.preset.name === "balanced" && g2.reason === "slow_frame" && !noSignal,
    { severe: g1.preset.name, slow: g2.preset.name, no_signal_changed: noSignal });

  const g = new PowerGovernor("quality", 0);
  let t = 0;
  g.sample(sample({ skipped: 10, now: (t += 1000) }));
  g.sample(sample({ skipped: 10, now: (t += 1000) }));
  const atSaver = g.preset.name === "saver";
  for (let i = 0; i < 40; i++) g.sample(sample({ skipped: 10, now: (t += 1000) })); // 最低档持续过载 40 秒
  const afterOneNormal = g.sample(sample({ now: (t += 1000) }));
  let early = false;
  for (let i = 0; i < 20; i++) early = g.sample(sample({ now: (t += 1000) })) || early; // 连续正常 21 秒
  g.sample(sample({ skipped: 3, now: (t += 1000) })); // 一个异常窗口（跳帧 9%）打断，计时归零
  for (let i = 0; i < 29; i++) early = g.sample(sample({ now: (t += 1000) })) || early; // 重新计时 29 秒
  const upAt30 = g.sample(sample({ now: (t += 1000) })); // 第 30 秒
  check("governor_upgrade_needs_30s_continuous", atSaver && !afterOneNormal && !early && upAt30 && g.preset.name === "balanced" && g.reason === "recovered",
    { at_saver: atSaver, upgraded_after_one_normal: afterOneNormal, upgraded_early: early, upgraded_at_30s: upAt30, final: g.preset.name });
  const gb = new PowerGovernor("quality", 0);
  check("governor_battery_floor", gb.setBattery(0.1, false, 0) && gb.preset.name === "saver" && !gb.setBattery(0.1, null, 1), { final: gb.preset.name });
  return out;
}

/* ---------- 真实 VideoSurface 集成 ---------- */

let host: HTMLDivElement | null = null;
const ownedStatuses: WmStatus[] = [];

async function makeWebm(): Promise<Blob> {
  const c = mk(); const ctx = ctx2d(c);
  const rec = new MediaRecorder(c.captureStream(30), { mimeType: "video/webm;codecs=vp8", videoBitsPerSecond: 4_000_000 });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => chunks.push(e.data);
  rec.start(100);
  const t0 = performance.now();
  await new Promise<void>((done) => {
    const step = () => {
      const t = performance.now() - t0;
      background(ctx); logo(ctx, LOGO);
      ctx.fillStyle = "#ff0"; ctx.fillRect(20 + ((t / 10) % 200), 140, 8, 8); // 每帧都有变化，保证持续出帧
      if (t < 2500) requestAnimationFrame(step); else done();
    };
    step();
  });
  const stopped = new Promise((r) => { rec.onstop = r; });
  rec.stop();
  await stopped;
  return new Blob(chunks, { type: "video/webm" });
}

async function mountVideo(): Promise<Check[]> {
  const out: Check[] = [];
  const check = (name: string, ok: boolean, info?: unknown) => out.push({ name, ok, info });
  const url = URL.createObjectURL(await makeWebm());
  host = document.createElement("div");
  host.style.cssText = "position:fixed;left:0;top:0;width:640px;height:360px";
  const host2 = document.createElement("div");
  host2.style.cssText = "position:fixed;left:0;top:400px;width:320px;height:180px";
  document.body.append(host, host2);
  const upstreamStatuses: WmStatus[] = [];
  const cfg: WmConfig = { enabled: true, mask: { kind: "fixed", rects: [LOGO], dilatePx: 2, featherPx: 3 }, preference: "balanced" };
  createRoot(host).render(<VideoSurface src={url} sourceKind="owned" autoPlay muted loop watermark={cfg} onWatermarkStatus={(s) => ownedStatuses.push(s)} />);
  // 上游分支：即使配置 enabled=true 也不得出现画布（外部请求由驱动脚本拦截）
  createRoot(host2).render(<VideoSurface src="https://fixture.invalid/v.m3u8" sourceKind="upstream" autoPlay={false} muted watermark={cfg} onWatermarkStatus={(s) => upstreamStatuses.push(s)} />);
  await sleep(2500);
  const video = host.querySelector("video")!;
  const last = ownedStatuses[ownedStatuses.length - 1];
  check("owned_canvas_mounted", !!host.querySelector("canvas[data-wm-canvas]"));
  check("owned_backend_shader_webgl", last?.backend === "shader_webgl" && last.stats.frames > 10 && last.tier === "S1",
    { backend: last?.backend, frames: last?.stats.frames, skipped: last?.stats.skippedFrames, playing: !video.paused });
  check("npu_not_claimed", ownedStatuses.length > 0 && ownedStatuses.every((s) => s.backend !== "npu_qnn_htp" && !s.npu.usable), { npu: last?.npu });
  check("upstream_no_canvas", !host2.querySelector("canvas") && !!host2.querySelector("video")
    && upstreamStatuses.every((s) => s.backend === "off" && s.offReason === "not_owned"), { statuses: upstreamStatuses.map((s) => s.offReason) });
  video.pause();
  await sleep(400);
  return out;
}

/** 截图是合成器实际显示的画面（WebGL 画布 preserveDrawingBuffer=false，drawImage 读不到）。 */
async function compareScreenshot(b64: string, phase: "processed" | "after_loss"): Promise<Check[]> {
  const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
  const a = mk(); ctx2d(a).drawImage(img, 0, 0, W, H);
  const b = mk(); ctx2d(b).drawImage(host!.querySelector("video")!, 0, 0, W, H);
  const clean = mk(); background(ctx2d(clean));
  const C = rgba(clean), A = rgba(a), B = rgba(b);
  const shotVsClean = psnr(C, A, LOGO), rawVsClean = psnr(C, B, LOGO);
  const outside = psnr(B, A, { x: 0.05, y: 0.3, w: 0.5, h: 0.3 }), inMaskVsRaw = psnr(B, A, LOGO);
  const info = { screenshot_vs_clean_in_mask_db: r3(shotVsClean), raw_video_vs_clean_in_mask_db: r3(rawVsClean), outside_vs_video_db: r3(outside), in_mask_vs_video_db: r3(inMaskVsRaw) };
  if (phase === "processed") return [{ name: "e2e_screenshot_logo_removed", ok: shotVsClean > rawVsClean + 6 && outside > 30, info }];
  // 覆盖层撤除后，显示的就是原视频本身（水印可见）
  return [{ name: "e2e_screenshot_after_loss_shows_video", ok: inMaskVsRaw > 30 && outside > 30, info }];
}

/** 审查第 2 项：暂停中（没有新帧回调）丢失 GPU 上下文，覆盖层必须立即撤除并上报降级。 */
async function loseContextWhilePaused(): Promise<Check[]> {
  const video = host!.querySelector("video")!;
  const canvas = host!.querySelector("canvas[data-wm-canvas]") as HTMLCanvasElement | null;
  const gl = canvas?.getContext("webgl2");
  const ext = gl?.getExtension("WEBGL_lose_context");
  if (!canvas || !ext) return [{ name: "context_loss_while_paused", ok: false, info: { canvas: !!canvas, ext: !!ext } }];
  const before = ownedStatuses.length;
  ext.loseContext();
  const t0 = performance.now();
  while (host!.querySelector("canvas[data-wm-canvas]") && performance.now() - t0 < 2000) await sleep(20);
  const removedMs = Math.round(performance.now() - t0);
  const last = ownedStatuses[ownedStatuses.length - 1];
  return [{
    name: "context_loss_while_paused",
    ok: video.paused && !host!.querySelector("canvas[data-wm-canvas]") && removedMs < 500
      && ownedStatuses.length > before && last.backend === "off" && last.offReason === "context_lost" && !!host!.querySelector("video"),
    info: { paused: video.paused, removed_ms: removedMs, backend: last?.backend, off_reason: last?.offReason },
  }];
}

// Reuses this synthetic-only fixture. Native IPC is explicitly MOCKED; not phone/NPU proof.
async function autoMissing(): Promise<Check[]> {
  const out: Check[] = [];
  const calls: string[] = [];
  const internals = window as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string) => Promise<unknown> } };
  const saved = internals.__TAURI_INTERNALS__;
  internals.__TAURI_INTERNALS__ = { invoke: async (cmd: string) => {
    calls.push(cmd);
    if (cmd === "plugin:hgvideo|auto_prepare") return { ready: false, reason: "detector_model_missing", backend: "off" };
    if (cmd === "plugin:hgvideo|auto_stop") return null;
    return { npu: { usable: false, reason: "native_player_required" } };
  } };
  const el = document.createElement("div");
  el.style.cssText = "position:fixed;inset:0;background:#151515;color:white;z-index:100";
  document.body.append(el);
  const root = createRoot(el);
  const url = URL.createObjectURL(await makeWebm()); // captureStream contains VIDEO ONLY
  const draw = (active: boolean) => root.render(<><AutoWatermarkSetting /><div style={{width:640,height:360,position:"relative"}}>
    <VideoSurface src={url} sourceKind="owned" active={active} autoPlay muted loop /></div></>);
  try {
    draw(true); await sleep(250);
    const video=el.querySelector("video")!;
    const toggle = el.querySelector('[aria-label="自动水印接入实验"]') as HTMLButtonElement;
    out.push({name:"auto_default_preference_on",ok:toggle.getAttribute("aria-pressed")==="true"});
    out.push({name:"auto_default_requires_rights_no_ipc",ok:!calls.includes("plugin:hgvideo|auto_prepare") && !calls.includes("plugin:hgvideo|auto_frame") && !el.querySelector("[data-auto-watermark-canvas]")});
    (el.querySelector('[data-auto-watermark-consent]') as HTMLButtonElement).click(); await sleep(100);
    Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "取消")?.click(); await sleep(250);
    out.push({name:"auto_cancel_rights_no_ipc",ok:!calls.includes("plugin:hgvideo|auto_prepare") && video===el.querySelector("video") && !video.paused});
    (el.querySelector('[data-auto-watermark-consent]') as HTMLButtonElement).click(); await sleep(100);
    const accept=Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "确认权利并启用本次会话");
    accept?.click(); await sleep(500);
    const same=el.querySelector("video"); const time=video.currentTime;
    await sleep(250);
    out.push({name:"auto_missing_keeps_video_identity_and_clock",ok:video===same && !video.paused && video.currentTime>time});
    out.push({name:"auto_missing_no_frame_ipc",ok:calls.includes("plugin:hgvideo|auto_prepare") && !calls.includes("plugin:hgvideo|auto_frame"),info:{calls}});
    const canvas=el.querySelector("[data-auto-watermark-canvas]") as HTMLCanvasElement;
    out.push({name:"auto_missing_transparent_original",ok:canvas?.style.visibility==="hidden" && el.textContent!.includes("缺少自动检测模型")});
    draw(false); await sleep(150);
    out.push({name:"auto_inactive_pauses_without_replacing_video",ok:video===el.querySelector("video") && video.paused && canvas.style.visibility==="hidden"});
    draw(true); await sleep(300);
    out.push({name:"auto_resume_original",ok:!video.paused && video===el.querySelector("video")});
    video.currentTime=.4; await sleep(150);
    out.push({name:"auto_seek_original",ok:video===el.querySelector("video") && !calls.includes("plugin:hgvideo|auto_frame") && canvas.style.visibility==="hidden"});
    (el.querySelector('[aria-label="自动水印接入实验"]') as HTMLButtonElement).click(); await sleep(100);
    out.push({name:"auto_disable_keeps_video",ok:video===el.querySelector("video") && !el.querySelector("[data-auto-watermark-canvas]")});
    out.push({name:"auto_explicit_off_persisted",ok:JSON.parse(localStorage.getItem("hghub_auto_watermark_v1") || "null")?.enabled===false});
  } finally { root.unmount(); el.remove(); URL.revokeObjectURL(url); internals.__TAURI_INTERNALS__=saved; }
  return out;
}
window.wm = { unit, mountVideo, compareScreenshot, loseContextWhilePaused, autoMissing };
createRoot(document.querySelector("#root")!).render(<div data-ready="watermark"><AutoWatermarkSetting /></div>);
