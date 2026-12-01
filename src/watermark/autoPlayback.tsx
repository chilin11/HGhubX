import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { platform } from "../api";
import { Modal, Toggle } from "../components/ui";
import { tracePlayback } from "../playbackDiagnostics";

// Preference defaults on, but does NOT imply permission. Rights remain session-only and
// are never inferred from a URL/account/login or the manual player's per-file acknowledgements.
const PREF_KEY = "hghub_auto_watermark_v1";
function loadEnabled(): boolean {
  try {
    const stored = localStorage.getItem(PREF_KEY);
    if (stored === null) return true;
    const value: unknown = JSON.parse(stored);
    if (typeof value === "boolean") return value;
    return !!value && typeof value === "object" && (value as { enabled?: unknown }).enabled === true;
  } catch { return false; } // Unreadable/corrupt preferences must not undo an explicit opt-out.
}
let state = { enabled: loadEnabled(), rights: false };
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const notify = () => listeners.forEach((fn) => fn());
const setEnabled = (value: boolean) => {
  state = { enabled: value, rights: value && state.rights };
  try { localStorage.setItem(PREF_KEY, JSON.stringify({ enabled: value })); } catch { /* Session choice still applies. */ }
  notify();
};
const confirmRights = () => { state = { ...state, rights: true }; notify(); };
const useAutoState = () => useSyncExternalStore(subscribe, () => state);
window.addEventListener("storage", (event) => {
  if (event.key === PREF_KEY || event.key === null) {
    state = { enabled: loadEnabled(), rights: false }; notify();
  }
});
const labels: Record<string, string> = {
  disabled: "自动处理已关闭", rights_required: "未确认本次素材权利，保持原画（可在设置中确认或关闭）",
  awaiting_playback: "等待播放；尚未验证 NPU", preparing: "检查检测模型与 HTP，原画播放中",
  detector_model_missing: "缺少自动检测模型，保持原画", not_android: "仅 Android 支持此原生接口，保持原画",
  ready: "模型就绪，等待可信水印（原画）", no_confirmed_watermark: "无已确认水印，保持原画",
  patch_ready: "当前帧 QNN HTP 修补", stale_patch: "处理赶不上视频时钟，保持原画",
  frame_budget_exceeded: "处理超预算，保持原画", unsupported_source: "无法安全读取画面，保持原画",
  source_too_large: "实验路径仅支持 SDR ≤720p，保持原画", frame_callback_missing: "缺少逐帧时钟，保持原画",
  power_saver: "系统省电中，保持原画", thermal: "温控保护，保持原画", battery_low: "低电量保护，保持原画",
  busy: "原生处理器忙，保持原画", cancelled: "处理已失效，保持原画", native_pipeline_failed: "原生处理失败，保持原画",
};
const label = (reason: string) => labels[reason] ?? `原画（${reason}）`;
export function AutoWatermarkSetting() {
  const { enabled: on, rights } = useAutoState();
  const [confirm, setConfirm] = useState(false);
  return <>
    <div className="flex items-center gap-3 px-3.5 py-3">
      <div className="flex-1 min-w-0">
        <div className="text-[12.5px] text-on">正常播放自动水印（接入实验）</div>
        <div className="text-[10.5px] text-mut">默认开启偏好，关闭会记住；仍须确认本次会话素材权利。当前安全回退版不含检测模型，保持原画，不改变音频和播放时钟。</div>
      </div>
      <Toggle on={on} onChange={(value) => { setEnabled(value); if (value && !rights) setConfirm(true); }} label="自动水印接入实验" />
    </div>
    {on && <div className="px-3.5 pb-3 text-[11px] text-mut">
      {rights ? "本次会话已确认权利；缺少可信模型时仍只播放原画。" : <button data-auto-watermark-consent="" className="hg-link" onClick={() => setConfirm(true)}>确认本次会话素材权利（未确认前保持原画）</button>}
    </div>}
    <Modal open={confirm} onClose={() => setConfirm(false)}>
      <div className="p-5 space-y-3">
        <div className="text-[15px] font-semibold">仅处理有权处理的素材</div>
        <p className="text-[12px] text-mut">我确认本次会话随后播放的 SDR 素材允许我移除水印。不得用来掩盖来源或侵犯作者权益。当前版本不含可用定位模型，仅原画播放。未来若启用可信模型，误检可能错误修补正常内容；缺模型、低置信、跟丢、超时或后端不可用均保持原画，不改变音频、倍速和播放时钟。</p>
        <button className="hg-btn w-full" onClick={() => { if (on) confirmRights(); setConfirm(false); }}>确认权利并启用本次会话</button>
        <button className="hg-link w-full" onClick={() => setConfirm(false)}>取消</button>
      </div>
    </Modal>
  </>;
}

type Reply = { ready: boolean; backend: string; reason: string; seq?: number; time?: number; png?: string;
  width?: number; height?: number; detectMs?: number; inferP95Ms?: number; nativeMs?: number };
export function useAutoWatermark(videoRef: RefObject<HTMLVideoElement | null>, src: string, active: boolean, eligible = true) {
  const { enabled: preferred, rights } = useAutoState();
  const on = preferred && rights;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [reason, setReason] = useState("awaiting_playback");
  const [running, setRunning] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [seekEpoch, setSeekEpoch] = useState(0);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const hide = () => { if (canvasRef.current) canvasRef.current.style.visibility = "hidden"; };
    const play = () => setRunning(!video.paused && !video.ended);
    const pause = () => { hide(); setRunning(false); };
    const seeking = () => { hide(); setSeekEpoch((n) => n + 1); };
    const visibility = () => { hide(); setVisible(!document.hidden); };
    play();
    video.addEventListener("play", play); video.addEventListener("pause", pause); video.addEventListener("ended", pause);
    video.addEventListener("emptied", pause); video.addEventListener("seeking", seeking); document.addEventListener("visibilitychange", visibility);
    return () => {
      video.removeEventListener("play", play); video.removeEventListener("pause", pause); video.removeEventListener("ended", pause);
      video.removeEventListener("emptied", pause); video.removeEventListener("seeking", seeking); document.removeEventListener("visibilitychange", visibility);
    };
  }, [videoRef, src]);
  useEffect(() => {
    const video = videoRef.current; const canvas = canvasRef.current;
    if (!on || !eligible || !active || !visible || !running || !src || !video || !canvas) { setReason("awaiting_playback"); return; }
    canvas.style.visibility = "hidden";
    if (platform !== "android") { setReason("not_android"); return; }
    if (!video.requestVideoFrameCallback) { setReason("frame_callback_missing"); return; }
    const token = `w${crypto.randomUUID().replace(/-/g, "")}`;
    let disposed = false, pending = false, seq = 0, callback = 0, lastCapture = -1000, late = 0, halted = false;
    let submitted = 0, applied = 0, stale = 0, lastReport = 0;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const capture = document.createElement("canvas");
    const context = capture.getContext("2d", { alpha: false });
    const output = canvas.getContext("2d");
    const hide = () => { canvas.style.visibility = "hidden"; };
    const stop = () => { void invoke("plugin:hgvideo|auto_stop", { request: { token } }).catch(() => {}); };
    const status = (r: string, metrics: Record<string, unknown> = {}) => {
      if (disposed) return;
      setReason(r);
      const now = performance.now();
      if (now - lastReport > 500 || r === "detector_model_missing" || r === "stale_patch") {
        lastReport = now;
        tracePlayback("watermark.auto", { reason: r, backend: r === "patch_ready" ? "npu_qnn_htp" : "off", submitted, applied, stale, ...metrics });
      }
    };
    const fail = (r: string) => { halted = true; hide(); status(r); stop(); };
    const tick: VideoFrameRequestCallback = (_now, frame) => {
      if (disposed || halted) return;
      hide(); seq++;
      callback = video.requestVideoFrameCallback(tick);
      if (video.paused || video.seeking || video.ended || document.hidden || pending || performance.now() - lastCapture < 83.34) return;
      const vw = video.videoWidth, vh = video.videoHeight;
      if (vw < 2 || vh < 2) return;
      if (vw * vh > 1280 * 720 || vw > 1280 || vh > 1280) { fail("source_too_large"); return; }
      const scale = Math.min(1, 640 / Math.max(vw, vh), Math.sqrt(640 * 360 / (vw * vh)));
      capture.width = Math.max(2, Math.floor(vw * scale)); capture.height = Math.max(2, Math.floor(vh * scale));
      const currentSeq = seq, time = frame.mediaTime, start = performance.now();
      let png: string;
      try {
        if (!context || !output) throw new Error("canvas");
        context.drawImage(video, 0, 0, capture.width, capture.height);
        png = capture.toDataURL("image/png").split(",")[1];
        if (!png || png.length > 1_400_000) throw new Error("frame too large");
      } catch { fail("unsupported_source"); return; }
      lastCapture = start; pending = true; submitted++;
      // A native timeout cannot cancel synchronous QNN. Invalidate this token, never enqueue a retry.
      const timeout = setTimeout(() => { if (!disposed && pending) fail("frame_budget_exceeded"); }, 1500);
      void invoke<Reply>("plugin:hgvideo|auto_frame", { request: { token, seq: currentSeq, time, png } }).then(async (r) => {
        if (disposed || halted) return;
        if (r.reason !== "patch_ready") {
          hide(); status(r.reason);
          if (!["no_confirmed_watermark", "busy", "frame_discontinuity"].includes(r.reason)) fail(r.reason);
          return;
        }
        if (!r.png || r.png.length > 1_400_000 || r.width !== capture.width || r.height !== capture.height || r.seq !== currentSeq || r.time !== time) { fail("native_pipeline_failed"); return; }
        const blob = await (await fetch(`data:image/png;base64,${r.png}`)).blob();
        const image = await createImageBitmap(blob);
        try {
          // Apply only to the exact displayed frame. At the next rVFC the transparent overlay is hidden.
          // Dropping a late patch is intentional: no frozen whole frame, stale moving mask or audio retiming.
          if (disposed || halted || seq !== currentSeq || video.seeking || video.paused || document.hidden || performance.now() - start > 80) {
            stale++; late++; hide(); status("stale_patch"); if (late >= 4) fail("stale_patch"); return;
          }
          canvas.width = image.width; canvas.height = image.height;
          output!.clearRect(0, 0, canvas.width, canvas.height); output!.drawImage(image, 0, 0);
          canvas.style.visibility = "visible"; applied++; late = 0;
          if (expiry) clearTimeout(expiry);
          expiry = setTimeout(hide, 80);
          status("patch_ready", { bridgeMs: performance.now() - start, nativeMs: r.nativeMs, detectMs: r.detectMs, inferP95Ms: r.inferP95Ms });
        } finally { image.close(); }
      }).catch(() => { if (!disposed && !halted) fail("native_pipeline_failed"); })
        .finally(() => { clearTimeout(timeout); pending = false; });
    };
    setReason("preparing");
    void invoke<Reply>("plugin:hgvideo|auto_prepare", { request: { token, rights: true } }).then((r) => {
      if (disposed) { stop(); return; }
      status(r.reason);
      if (r.ready) callback = video.requestVideoFrameCallback(tick);
      else stop();
    }).catch(() => { if (!disposed) status("native_pipeline_failed"); });
    return () => { disposed = true; hide(); if (expiry) clearTimeout(expiry); if (callback) video.cancelVideoFrameCallback(callback); stop(); };
  }, [on, eligible, active, visible, running, src, seekEpoch, videoRef]);
  return { canvasRef, enabled: on && eligible, text: label(!preferred ? "disabled" : !rights ? "rights_required" : reason) };
}

export function AutoWatermarkBadge({ text }: { text: string }) {
  return <span data-auto-watermark-status="" role="status" className="absolute left-2 top-2 z-10 max-w-[85%] rounded bg-black/65 px-2 py-1 text-[10px] leading-tight text-white pointer-events-none">{text}</span>;
}
