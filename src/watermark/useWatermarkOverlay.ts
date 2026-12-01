import { useEffect, useRef, useState, type RefObject } from "react";
import { tracePlayback } from "../playbackDiagnostics";
import { gradient, matchTemplate, padRect, searchTileSize, SwitchingDetector, SWITCH_PAD, Tracker } from "./detect";
import { maskHasRegions } from "./maskStore";
import { probeNpu, type NpuProbe } from "./nativeProbe";
import { PowerGovernor } from "./powerGovernor";
import { WatermarkPipeline } from "./shaderPipeline";
import { EMPTY_STATS, type MaskSpec, type Rect, type TrackState, type WmConfig, type WmOffReason, type WmStats, type WmStatus } from "./types";

/* L0 驱动：requestVideoFrameCallback 每出一帧处理一次（设计 §4.2）。
 * - 暂停/后台时浏览器不再回调，零开销；功能关闭时不创建画布与 GL 上下文。
 * - 任何 GL 故障只会让画布卸载、退回直通，不影响 <video> 播放。
 * - 状态如实上报：backend 只会是 off 或 shader_webgl，这条路径不存在 NPU 推理。 */

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number; presentedFrames: number }) => void) => number;
  cancelVideoFrameCallback?: (h: number) => void;
};

type BatteryLike = EventTarget & { level: number; charging: boolean };

const pct = (arr: number[], q: number) => {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const r2 = (v: number) => Math.round(v * 100) / 100;

export function offStatus(reason: WmOffReason, npu: NpuProbe): WmStatus {
  return { backend: "off", offReason: reason, npu, tier: "S0", inferEvery: 0, activeRects: [], track: "none", stats: EMPTY_STATS };
}

export function useWatermarkOverlay({ videoRef, canvasRef, eligible, config, srcKey, onStatus }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /** watermarkEligible(sourceKind) 的结果；为 false 时本 hook 什么都不做 */
  eligible: boolean;
  config?: WmConfig;
  /** 换源时重建管线与时域状态 */
  srcKey: string;
  onStatus?: (s: WmStatus) => void;
}): { canvas: boolean } {
  const [failed, setFailed] = useState<WmOffReason | null>(null);
  const [npu, setNpu] = useState<NpuProbe>({ usable: false, reason: "probing" });
  const cfgRef = useRef(config);
  cfgRef.current = config;
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;
  const redrawRef = useRef<(() => void) | null>(null);
  const npuRef = useRef(npu);
  npuRef.current = npu;
  const emitRef = useRef<(() => void) | null>(null);

  const enabled = !!(eligible && config?.enabled);
  const hasRegions = !!(config && maskHasRegions(config));
  const canvas = enabled && hasRegions && !failed;

  useEffect(() => {
    if (!eligible) return;
    let alive = true;
    void probeNpu().then((p) => {
      if (!alive) return;
      setNpu(p);
      tracePlayback("wm.probe", { npu_usable: p.usable, reason: p.reason });
    });
    return () => { alive = false; };
  }, [eligible]);

  useEffect(() => { setFailed(null); }, [srcKey]);

  /* 关闭/不可用时也上报一次真实状态 */
  useEffect(() => {
    if (canvas) return;
    const reason: WmOffReason = !eligible ? "not_owned" : failed ? failed : !config?.enabled ? "disabled" : "no_mask";
    statusRef.current?.(offStatus(reason, npu));
    if (eligible) tracePlayback("wm.backend", { backend: "off", off_reason: reason });
  }, [canvas, eligible, failed, config?.enabled, npu]);

  /* 遮罩或档位偏好变化：暂停中也立刻重画当前帧 */
  useEffect(() => { redrawRef.current?.(); }, [config]);
  useEffect(() => { emitRef.current?.(); }, [npu]);

  useEffect(() => {
    if (!canvas) return;
    const video = videoRef.current as VideoWithRvfc | null;
    const cv = canvasRef.current;
    if (!video || !cv) return;
    // 上下文丢失事件异步到达（早于此不会触发），立即置失败并卸载画布，露出原视频。
    const pipe = WatermarkPipeline.create(cv, () => fail("context_lost"));
    if (!pipe) { setFailed("webgl2_unavailable"); return; }
    tracePlayback("wm.backend", { backend: "shader_webgl" });

    let disposed = false;
    let handle = 0;
    const usingRvfc = typeof video.requestVideoFrameCallback === "function";
    const gov = new PowerGovernor(cfgRef.current?.preference ?? "balanced", performance.now());
    let lastPref = cfgRef.current?.preference;
    let maskKey = "";
    let detector: SwitchingDetector | null = null;
    let tracker: Tracker | null = null;
    let trackState: TrackState = "none";
    let frameNo = 0;
    let activeRects: Rect[] = [];
    // 统计
    let cpu: number[] = [];
    let det: number[] = [];
    let winFrames = 0, winSkipped = 0, totalFrames = 0, totalSkipped = 0;
    let lastPresented = -1, lastNow = 0, frameInterval = 1000 / 30;
    const q0 = video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    let lastWindow = performance.now(), lastLog = lastWindow, lastEmit = 0;
    let box = { w: cv.clientWidth, h: cv.clientHeight };
    let lastMediaTime = -1;

    const fail = (r: WmOffReason, err?: unknown) => {
      if (disposed) return;
      tracePlayback("wm.error", { reason: r, error: err instanceof Error ? err.message.slice(0, 160) : undefined });
      setFailed(r);
    };

    const ensureMask = (m: MaskSpec) => {
      const key = JSON.stringify(m);
      if (key === maskKey) return;
      maskKey = key;
      detector = m.kind === "switching" && m.template ? new SwitchingDetector(m.candidates.length, m.holdFrames) : null;
      tracker = m.kind === "tracked" && m.template.grad ? new Tracker(m.template.ref, m.searchPx) : null;
      trackState = tracker ? tracker.state : "none";
      pipe.resetTemporal();
    };

    const rectsFor = (m: MaskSpec, t: number, vw: number, vh: number, detectNow: boolean): Rect[] => {
      if (m.kind === "fixed") {
        if (m.ranges && m.ranges.length && !m.ranges.some((r) => t >= r.from && t <= r.to)) return [];
        return m.rects;
      }
      if (m.kind === "switching") {
        if (!m.template || !detector) return m.candidates;
        if (detectNow) {
          const tm = m.template;
          const t0 = performance.now();
          const regions = m.candidates.map((c) => ({ rect: padRect(c, tm, SWITCH_PAD), w: tm.w + 2 * SWITCH_PAD, h: tm.h + 2 * SWITCH_PAD }));
          const tiles = pipe.probe(regions);
          detector.update(tiles.map((lum, i) => matchTemplate(gradient(lum, regions[i].w, regions[i].h), regions[i].w, regions[i].h, tm).score));
          det.push(performance.now() - t0);
        }
        const on = detector.active();
        return m.candidates.filter((_, i) => on[i]);
      }
      const ref = m.template.ref;
      if (!m.template.grad || !tracker) return [ref];
      if (detectNow) {
        const tm = m.template.grad;
        const t0 = performance.now();
        const win = tracker.window(t, vw, vh);
        const { tw, th } = searchTileSize(win, ref, tm, vw, vh);
        const [lum] = pipe.probe([{ rect: win, w: tw, h: th }]);
        const match = matchTemplate(gradient(lum, tw, th), tw, th, tm);
        // 窗口与模板逐轴同尺度：fx/tw、fy/th 分别映射回窗口宽高。窗口被裁到画面内时仍是线性映射。
        if (tracker.update(t, win, match, tw, th)) {
          tracePlayback("wm.track", { state: tracker.state, score: r2(match.score) });
        }
        trackState = tracker.state;
        det.push(performance.now() - t0);
      }
      const a = tracker.activeRect(t);
      return a ? [a] : [];
    };

    const emit = (force: boolean) => {
      const now = performance.now();
      if (!force && now - lastEmit < 250) return;
      lastEmit = now;
      const p = gov.preset;
      const stats: WmStats = {
        frames: totalFrames,
        skippedFrames: totalSkipped,
        droppedFrames: Math.max(0, (video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0) - q0),
        cpuP50Ms: r2(pct(cpu, 0.5)), cpuP95Ms: r2(pct(cpu, 0.95)), detectP95Ms: r2(pct(det, 0.95)),
        detectEvery: p.detectEvery, temporal: p.temporal,
      };
      statusRef.current?.({
        backend: "shader_webgl", npu: npuRef.current, tier: "S1", inferEvery: 0, activeRects, track: trackState,
        tierReason: `${p.name}:${gov.reason}`, stats,
      });
    };

    const process = (now: number, presented: number | null, mediaTime: number) => {
      const cfg = cfgRef.current;
      if (!cfg || disposed) return;
      if (pipe.lost) { fail("context_lost"); return; }
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw || !vh) return;
      if (cfg.preference !== lastPref) {
        lastPref = cfg.preference;
        if (gov.setPreference(cfg.preference, now)) tracePlayback("wm.tier", { preset: gov.preset.name, reason: gov.reason });
      }
      ensureMask(cfg.mask);
      const p = gov.preset;
      const t0 = performance.now();
      try {
        pipe.upload(video, vw, vh);
        const fit = getComputedStyleFit(cv);
        const scale = fit === "cover" ? Math.max(box.w / vw, box.h / vh) : Math.min(box.w / vw, box.h / vh);
        const k = Math.min(1, Math.max(0.1, (scale || 1) * (window.devicePixelRatio || 1)));
        pipe.setOutputSize(Math.max(2, Math.round(vw * k)), Math.max(2, Math.round(vh * k)));
        activeRects = rectsFor(cfg.mask, mediaTime, vw, vh, frameNo % p.detectEvery === 0);
        pipe.render(activeRects, { dilatePx: cfg.mask.dilatePx, featherPx: cfg.mask.featherPx, temporal: p.temporal });
      } catch (e) { fail("gl_error", e); return; }
      frameNo++;
      cpu.push(performance.now() - t0);
      if (cpu.length > 240) cpu = cpu.slice(-120);
      if (det.length > 240) det = det.slice(-120);
      winFrames++; totalFrames++;
      if (presented !== null) {
        if (lastPresented >= 0 && presented > lastPresented + 1 && !video.paused) {
          const miss = presented - lastPresented - 1;
          winSkipped += miss; totalSkipped += miss;
        }
        if (lastPresented >= 0 && presented === lastPresented + 1 && lastNow > 0) {
          const d = now - lastNow;
          if (d > 4 && d < 200) frameInterval = 0.9 * frameInterval + 0.1 * d;
        }
        lastPresented = presented;
        lastNow = now;
      }
      if (now - lastWindow >= 1000) {
        if (gov.sample({ frames: winFrames, skipped: winSkipped, cpuP95Ms: pct(cpu, 0.95), frameIntervalMs: frameInterval, windowMs: now - lastWindow, now })) {
          tracePlayback("wm.tier", { preset: gov.preset.name, reason: gov.reason });
          pipe.resetTemporal();
        }
        winFrames = 0; winSkipped = 0; lastWindow = now;
        emit(true);
      } else emit(false);
      if (now - lastLog >= 5000) {
        lastLog = now;
        tracePlayback("wm.stats", { frames: totalFrames, skipped: totalSkipped, cpu_p50_ms: r2(pct(cpu, 0.5)), cpu_p95_ms: r2(pct(cpu, 0.95)), detect_p95_ms: r2(pct(det, 0.95)), preset: gov.preset.name, track: trackState });
      }
    };

    const onRvfc = (now: number, meta: { mediaTime: number; presentedFrames: number }) => {
      if (disposed) return;
      handle = video.requestVideoFrameCallback!(onRvfc);
      process(now, meta.presentedFrames, meta.mediaTime);
    };
    const onRaf = (now: number) => {
      if (disposed) return;
      handle = requestAnimationFrame(onRaf);
      // 没有 rVFC 的 WebView：只在画面时间变化时处理，暂停时不耗电
      if (video.currentTime === lastMediaTime || video.readyState < 2) return;
      lastMediaTime = video.currentTime;
      process(now, null, video.currentTime);
    };
    const schedule = () => { handle = usingRvfc ? video.requestVideoFrameCallback!(onRvfc) : requestAnimationFrame(onRaf); };
    const cancel = () => { if (usingRvfc) video.cancelVideoFrameCallback?.(handle); else cancelAnimationFrame(handle); };

    const redraw = () => { if (!disposed && video.readyState >= 2) process(performance.now(), null, video.currentTime); };
    redrawRef.current = () => { if (video.paused) redraw(); };
    emitRef.current = () => emit(true);

    const ro = new ResizeObserver(() => { box = { w: cv.clientWidth, h: cv.clientHeight }; if (video.paused) redraw(); });
    ro.observe(cv);
    const onSeeking = () => { pipe.resetTemporal(); detector?.reset(); tracker?.reset(); lastPresented = -1; };
    video.addEventListener("seeking", onSeeking);

    let battery: BatteryLike | null = null;
    const onBattery = () => {
      if (battery && gov.setBattery(battery.level, battery.charging, performance.now())) tracePlayback("wm.tier", { preset: gov.preset.name, reason: gov.reason });
    };
    const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryLike> };
    nav.getBattery?.().then((b) => {
      if (disposed) return;
      battery = b;
      b.addEventListener("levelchange", onBattery);
      b.addEventListener("chargingchange", onBattery);
      onBattery();
    }).catch(() => { /* WebView 未暴露电量接口：该信号不参与 */ });

    schedule();
    redraw();
    emit(true);

    return () => {
      disposed = true;
      cancel();
      ro.disconnect();
      video.removeEventListener("seeking", onSeeking);
      if (battery) { battery.removeEventListener("levelchange", onBattery); battery.removeEventListener("chargingchange", onBattery); }
      redrawRef.current = null;
      emitRef.current = null;
      // 会主动 loseContext：调用方必须用 key={srcKey} 让画布随换源重建
      pipe.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvas, srcKey]);

  return { canvas };
}

function getComputedStyleFit(el: HTMLElement): "cover" | "contain" {
  return el.classList.contains("object-cover") ? "cover" : "contain";
}
