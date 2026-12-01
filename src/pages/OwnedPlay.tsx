import { useEffect, useMemo, useRef, useState } from "react";
import VideoSurface, { type VideoHandle } from "../components/VideoSurface";
import { Modal, Toggle } from "../components/ui";
import { IBack, IPauseF, IPlayF, IPlus, ITrash } from "../icons";
import { useStore } from "../store";
import { isAndroid } from "../api";
import { openNativeOwnedPlayer } from "../watermark/nativePlayer";
import { captureTemplateFromVideo } from "../watermark/detect";
import MaskEditor from "../watermark/MaskEditor";
import { defaultMask, fingerprint, loadMask, loadPrefs, saveMask, savePrefs, type WmPrefs } from "../watermark/maskStore";
import {
  BACKEND_LABEL, MAX_RECTS, NPU_REASON_LABEL, OFF_REASON_LABEL,
  type MaskSpec, type Rect, type WmConfig, type WmPreference, type WmStatus,
} from "../watermark/types";

/* 自有素材播放页（设计 §1 / §4.1）：手动 WebGL / 原生实验入口；另有正常播放的可选自动接口。
 * 素材只来自系统文件选择器选中的本地文件（blob:），不经 hg 代理、不出网。
 * 处理只发生在显示路径：不落盘、不转码、不导出。 */

type Picked = { url: string; name: string; size: number };
type Mode = MaskSpec["kind"];

const MODE_LABEL: Record<Mode, string> = { fixed: "固定位置", switching: "位置轮换", tracked: "跟踪移动" };
const PREF_LABEL: Record<WmPreference, string> = { quality: "画质", balanced: "均衡", saver: "省电" };

const fmt = (s: number) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), ss = Math.floor(s % 60);
  return `${m}:${ss.toString().padStart(2, "0")}`;
};

function regionsOf(m: MaskSpec): Rect[] {
  return m.kind === "fixed" ? m.rects : m.kind === "switching" ? m.candidates : [m.template.ref];
}

function convert(m: MaskSpec, to: Mode): MaskSpec {
  if (m.kind === to) return m;
  const rs = m.kind === "tracked" && m.template.ref.w === 0 ? [] : regionsOf(m);
  const base = { dilatePx: m.dilatePx, featherPx: m.featherPx };
  if (to === "fixed") return { kind: "fixed", rects: rs, ...base };
  if (to === "switching") return { kind: "switching", candidates: rs, holdFrames: 6, ...base };
  return { kind: "tracked", template: { ref: rs[0] ?? { x: 0, y: 0, w: 0, h: 0 }, atSeconds: 0 }, searchPx: 48, ...base };
}

export default function OwnedPlay({ onBack, active }: { onBack: () => void; active: boolean }) {
  const { toast } = useStore();
  const inputRef = useRef<HTMLInputElement>(null);
  const vref = useRef<VideoHandle>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [fp, setFp] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [paused, setPaused] = useState(true);
  const [vsize, setVsize] = useState<{ w: number; h: number } | null>(null);
  const [err, setErr] = useState("");
  const [mask, setMask] = useState<MaskSpec>(defaultMask);
  const [enabled, setEnabled] = useState(false);
  const [prefs, setPrefs] = useState<WmPrefs>(loadPrefs);
  const [ackOpen, setAckOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState(-1);
  const [showActive, setShowActive] = useState(true);
  const [compare, setCompare] = useState(false);
  const [status, setStatus] = useState<WmStatus | null>(null);
  const [nativeOpening, setNativeOpening] = useState(false);

  const openNative = async () => {
    if (nativeOpening) return;
    vref.current?.pause();
    setNativeOpening(true);
    try { await openNativeOwnedPlayer(); }
    catch { toast("原生播放器不可用，请确认已安装包含 hgvideo 插件的 Android 构建", "info"); }
    finally { setNativeOpening(false); }
  };

  useEffect(() => () => { if (picked) URL.revokeObjectURL(picked.url); }, [picked]);
  useEffect(() => { if (fp) saveMask(fp, mask); }, [fp, mask]);
  useEffect(() => { savePrefs(prefs); }, [prefs]);

  const onPick = (f: File | undefined) => {
    if (!f) return;
    if (f.type && !f.type.startsWith("video/")) { toast("请选择视频文件", "info"); return; }
    setPicked({ url: URL.createObjectURL(f), name: f.name, size: f.size });
    setFp(null); setDuration(0); setTime(0); setVsize(null); setErr("");
    setMask(defaultMask()); setEnabled(false); setEditing(false); setSelected(-1); setStatus(null);
  };

  const onDuration = (d: number) => {
    setDuration(d);
    if (!picked || fp || !(d > 0)) return;
    const key = fingerprint(picked.name, picked.size, d);
    setFp(key);
    const saved = loadMask(key);
    if (saved) setMask(saved);
  };

  const config: WmConfig = useMemo(() => ({ enabled, mask, preference: prefs.preference }), [enabled, mask, prefs.preference]);
  const regions = regionsOf(mask).filter((r) => r.w > 0 && r.h > 0);

  const requestEnable = (on: boolean) => {
    if (!on) { setEnabled(false); return; }
    if (fp && prefs.acknowledged.includes(fp)) setEnabled(true);
    else setAckOpen(true);
  };

  const capture = (r: Rect) => {
    const v = vref.current?.el();
    if (!v) return undefined;
    try { return captureTemplateFromVideo(v, r) ?? undefined; }
    catch { toast("无法读取当前画面，模板未采集", "info"); return undefined; }
  };

  const addRect = (r: Rect) => {
    setMask((m) => {
      if (m.kind === "fixed") return m.rects.length >= MAX_RECTS ? m : { ...m, rects: [...m.rects, r] };
      if (m.kind === "switching") return m.candidates.length >= MAX_RECTS ? m : { ...m, candidates: [...m.candidates, r] };
      return { ...m, template: { ref: r, atSeconds: vref.current?.el()?.currentTime ?? time, grad: capture(r) } };
    });
    setSelected(mask.kind === "tracked" ? 0 : regions.length);
  };

  const removeSelected = () => {
    if (selected < 0) return;
    setMask((m) => {
      if (m.kind === "fixed") return { ...m, rects: m.rects.filter((_, i) => i !== selected) };
      if (m.kind === "switching") return { ...m, candidates: m.candidates.filter((_, i) => i !== selected), template: undefined };
      return { ...m, template: { ref: { x: 0, y: 0, w: 0, h: 0 }, atSeconds: 0 } };
    });
    setSelected(-1);
  };

  const captureSwitchTemplate = () => {
    if (mask.kind !== "switching" || selected < 0) return;
    const t = capture(mask.candidates[selected]);
    if (!t) return;
    setMask({ ...mask, template: t });
    toast(`已用区域 ${selected + 1} 的当前画面采集模板`, "ok");
  };

  const editingDisabledReason = !picked ? "请先选择本地视频" : !vsize ? "等待画面加载" : "";

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 flex items-center gap-2 px-3 py-2 bg-s1" style={{ paddingTop: "calc(var(--sat, 0px) + 8px)" }}>
        <button onClick={onBack} aria-label="返回" className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
        <div className="flex-1 min-w-0">
          <div className="text-[15px] font-bold text-on">本地视频</div>
          <div className="text-[10.5px] text-mut truncate">仅限你有权处理的自有素材 · 本页无声播放 · 不保存、不导出</div>
        </div>
        <button onClick={() => inputRef.current?.click()} className="h-9 px-3 rounded-full bg-pc text-on-pc text-[12px] font-semibold pressable">
          {picked ? "换一个" : "选择视频"}
        </button>
        <input ref={inputRef} type="file" accept="video/*" className="hidden" aria-label="选择本地视频"
          onChange={(e) => { onPick(e.target.files?.[0]); e.target.value = ""; }} />
      </div>

      {isAndroid && (
        <div className="shrink-0 px-4 py-3 bg-s2">
          <button onClick={openNative} disabled={nativeOpening}
            className="h-9 px-4 rounded-full bg-pc text-on-pc text-[12px] font-semibold disabled:opacity-40">
            {nativeOpening ? "正在打开…" : "打开原生 HTP 实验播放器（全程无声）"}
          </button>
          <p className="text-[10.5px] text-mut mt-1.5">独立原生页重新选择本地素材、暂停框选并确认权利后启用 NPU。仅验证过 SM8750；不保证实时帧率、通用画质或节能。下方仍是 WebGL，绝非 NPU。</p>
        </div>
      )}

      <div className="relative shrink-0 bg-black" style={{ height: "min(56vh, 56.25vw + 1px)", minHeight: 180 }}>
        {picked ? (
          <div className={`absolute inset-0 ${compare ? "[&_canvas]:invisible" : ""}`}>
            <VideoSurface ref={vref} src={picked.url} sourceKind="owned" autoPlay={false} active={active} muted
              diagnosticContext={{ page: "owned" }} watermark={config} onWatermarkStatus={setStatus}
              onDuration={onDuration} onTime={setTime} onSize={(w, h) => setVsize((s) => (s && s.w === w && s.h === h ? s : { w, h }))}
              onPlaying={() => { setPaused(false); setErr(""); }} onPause={() => setPaused(true)} onEnded={() => setPaused(true)}
              onError={(m) => setErr(m)}
              onClick={editing ? undefined : () => vref.current?.toggle()}>
              <MaskEditor videoSize={vsize} rects={regions} active={status?.activeRects ?? []} editing={editing}
                selected={selected} onSelect={setSelected} onAdd={addRect} showActive={showActive && enabled} />
            </VideoSurface>
          </div>
        ) : (
          <button onClick={() => inputRef.current?.click()} className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80 pressable">
            <IPlus size={30} />
            <span className="text-[13px]">选择手机或电脑上的视频文件</span>
            <span className="text-[10.5px] text-white/50 px-8 text-center">在线片源不提供水印处理；本页只播放你本地选择的文件</span>
          </button>
        )}
        {err && <div role="alert" className="absolute left-3 right-3 bottom-3 text-[11.5px] text-white bg-black/70 rounded px-2 py-1">{err}</div>}
      </div>

      {picked && (
        <div className="shrink-0 flex items-center gap-2 px-3 py-2 bg-s1">
          <button onClick={() => vref.current?.toggle()} aria-label={paused ? "播放" : "暂停"} className="w-9 h-9 rounded-full bg-s3 flex items-center justify-center text-on pressable">
            {paused ? <IPlayF size={16} /> : <IPauseF size={16} />}
          </button>
          <span className="text-[11px] text-mut tabular-nums w-10 text-right">{fmt(time)}</span>
          <input type="range" min={0} max={duration || 0} step={0.05} value={Math.min(time, duration || 0)} aria-label="播放进度"
            onChange={(e) => vref.current?.seek(Number(e.target.value), "owned_slider")} className="flex-1 accent-(--p-primary)" />
          <span className="text-[11px] text-mut tabular-nums w-10">{fmt(duration)}</span>
          <button disabled={!enabled}
            onPointerDown={() => setCompare(true)} onPointerUp={() => setCompare(false)} onPointerLeave={() => setCompare(false)} onPointerCancel={() => setCompare(false)}
            className="h-8 px-2.5 rounded-full bg-s3 text-[11px] text-on pressable disabled:opacity-40">按住看原画</button>
        </div>
      )}

      <div className="flex-1 scroll-y px-4 pb-10">
        <div className="max-w-[720px] mx-auto">
          <div className="text-[10.5px] font-semibold text-dim tracking-wide px-1 mt-4 mb-1.5">水印处理</div>
          <div className="rounded-(--r-md) bg-s2 divide-y divide-s3">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">实时处理</div>
                <div className="text-[10.5px] text-mut">默认关闭；首次开启需确认你有权处理该素材</div>
              </div>
              <Toggle label="实时处理" on={enabled} disabled={!picked || !fp} onChange={requestEnable} />
            </div>

            <div className="px-3.5 py-3">
              <div className="text-[12.5px] text-on mb-2">水印类型</div>
              <div className="flex gap-1.5">
                {(Object.keys(MODE_LABEL) as Mode[]).map((k) => (
                  <button key={k} onClick={() => { setMask((m) => convert(m, k)); setSelected(-1); }}
                    className={`flex-1 h-8 rounded-full text-[11.5px] pressable ${mask.kind === k ? "bg-pc text-on-pc font-semibold" : "bg-s3 text-on"}`}>{MODE_LABEL[k]}</button>
                ))}
              </div>
              <div className="text-[10.5px] text-mut mt-2">
                {mask.kind === "fixed" && "框出画面上固定不动的水印，可框多处（最多 8 处）。"}
                {mask.kind === "switching" && "框出水印会出现的每个位置，再选中一个此刻有水印的位置“采集模板”，播放时自动判断水印在哪里。没有模板时所有位置都会处理。"}
                {mask.kind === "tracked" && "暂停在水印清晰可见的一帧，框住水印，播放时按图样跟踪它的移动。跟丢后会停止处理该水印。任意未知的移动水印不支持。"}
              </div>
            </div>

            <div className="px-3.5 py-3">
              <div className="flex items-center gap-2">
                <button disabled={!!editingDisabledReason} onClick={() => { setEditing((e) => !e); if (!editing) vref.current?.pause(); }}
                  className={`h-8 px-3 rounded-full text-[11.5px] pressable disabled:opacity-40 ${editing ? "bg-primary text-on-primary font-semibold" : "bg-s3 text-on"}`}>
                  {editing ? "完成标注" : "在画面上框选"}
                </button>
                <button disabled={selected < 0} onClick={removeSelected} aria-label="删除选中区域"
                  className="h-8 px-3 rounded-full bg-s3 text-[11.5px] text-on pressable disabled:opacity-40 flex items-center gap-1"><ITrash size={14} />删除</button>
                {mask.kind === "switching" && (
                  <button disabled={selected < 0 || !vsize} onClick={captureSwitchTemplate}
                    className="h-8 px-3 rounded-full bg-s3 text-[11.5px] text-on pressable disabled:opacity-40">采集模板</button>
                )}
              </div>
              <div className="text-[10.5px] text-mut mt-2">
                {editingDisabledReason || `已标注 ${regions.length} 处`}
                {mask.kind === "switching" && (mask.template ? " · 已有模板" : " · 未采集模板")}
                {mask.kind === "tracked" && regions.length > 0 && (mask.template.grad ? " · 已采集跟踪图样" : " · 图样采集失败，将按固定位置处理")}
              </div>
            </div>

            <div className="px-3.5 py-3 grid grid-cols-2 gap-3">
              <label className="text-[11px] text-mut">外扩 {mask.dilatePx}px
                <input type="range" min={0} max={16} step={1} value={mask.dilatePx} className="w-full accent-(--p-primary)"
                  onChange={(e) => setMask((m) => ({ ...m, dilatePx: Number(e.target.value) }))} />
              </label>
              <label className="text-[11px] text-mut">羽化 {mask.featherPx}px
                <input type="range" min={0} max={24} step={1} value={mask.featherPx} className="w-full accent-(--p-primary)"
                  onChange={(e) => setMask((m) => ({ ...m, featherPx: Number(e.target.value) }))} />
              </label>
            </div>

            <div className="px-3.5 py-3">
              <div className="text-[12.5px] text-on mb-2">功耗偏好</div>
              <div className="flex gap-1.5">
                {(Object.keys(PREF_LABEL) as WmPreference[]).map((k) => (
                  <button key={k} onClick={() => setPrefs((p) => ({ ...p, preference: k }))}
                    className={`flex-1 h-8 rounded-full text-[11.5px] pressable ${prefs.preference === k ? "bg-pc text-on-pc font-semibold" : "bg-s3 text-on"}`}>{PREF_LABEL[k]}</button>
                ))}
              </div>
              <div className="text-[10.5px] text-mut mt-2">省电档关闭时域平滑并降低检测频率；卡顿或低电量时会自动降档，稳定 30 秒后再恢复。</div>
            </div>

            <div className="flex items-center gap-3 px-3.5 py-3">
              <div className="flex-1 text-[12.5px] text-on">在画面上显示识别到的区域</div>
              <Toggle label="显示识别区域" on={showActive} onChange={setShowActive} />
            </div>
          </div>

          <div className="text-[10.5px] font-semibold text-dim tracking-wide px-1 mt-4 mb-1.5">实际运行状态</div>
          <div className="rounded-(--r-md) bg-s2 px-3.5 py-3 text-[11px] text-mut space-y-1" aria-live="polite">
            <div><span className="text-on">处理后端：</span>{status ? BACKEND_LABEL[status.backend] : "—"}
              {status?.backend === "off" && status.offReason ? `（${OFF_REASON_LABEL[status.offReason]}）` : ""}</div>
            <div><span className="text-on">NPU：</span>{status ? (status.npu.reason === "native_player_required" ? NPU_REASON_LABEL[status.npu.reason] : status.npu.usable ? "可用（但本页的 WebView 路径不使用 NPU）" : `不可用 · ${NPU_REASON_LABEL[status.npu.reason]}`) : "—"}</div>
            {status && status.backend !== "off" && (
              <>
                <div><span className="text-on">档位：</span>{status.tier} · {status.tierReason} · 检测每 {status.stats.detectEvery} 帧 · 时域平滑{status.stats.temporal ? "开" : "关"}</div>
                <div><span className="text-on">实测：</span>已处理 {status.stats.frames} 帧 · 未经处理被跳过 {status.stats.skippedFrames} 帧 · 播放器丢帧 {status.stats.droppedFrames}</div>
                <div><span className="text-on">每帧提交耗时：</span>p50 {status.stats.cpuP50Ms} ms · p95 {status.stats.cpuP95Ms} ms{status.stats.detectP95Ms ? ` · 检测 p95 ${status.stats.detectP95Ms} ms` : ""}</div>
                {mask.kind !== "fixed" && <div><span className="text-on">跟踪：</span>{status.track} · 生效区域 {status.activeRects.length}</div>}
                <div className="text-dim">耗时为 JS 侧提交与回读时间，不含 GPU 实际执行时间；不代表功耗实测。</div>
              </>
            )}
          </div>
        </div>
      </div>

      <Modal open={ackOpen} onClose={() => setAckOpen(false)} width={380}>
        <div className="p-5">
          <h2 className="text-[14.5px] font-bold text-on">确认素材权利</h2>
          <p className="text-[12px] text-mut mt-2 leading-relaxed">
            水印处理仅用于你拥有或已获授权处理的素材（例如自己拍摄、剪辑的视频）。请勿用于去除他人作品或网站的水印与标识。
            处理只在播放时显示，不会保存或导出文件。
          </p>
          <div className="flex justify-end gap-2 mt-4">
            <button onClick={() => setAckOpen(false)} className="h-9 px-4 rounded-full bg-s2 text-[12px] text-on pressable">取消</button>
            <button onClick={() => {
              if (fp) setPrefs((p) => ({ ...p, acknowledged: [...p.acknowledged.filter((x) => x !== fp), fp] }));
              setAckOpen(false);
              setEnabled(true);
            }} className="h-9 px-4 rounded-full bg-primary text-on-primary text-[12px] font-semibold pressable">我有权处理该素材</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
