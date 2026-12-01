import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { hostOf } from "../api";
import { useStore } from "../store";
import { SwitchConfirm, useCurrentSource, useSourceSwitch } from "../sourceSwitch";
import { sourceName, type SourceCheck, type SourceEntry } from "../sources";
import { useBackLayer } from "./ui";
import { ICheck, IChevR, IChevronDown, IGlobe } from "../icons";

/* 顶部视频源下拉：显示当前源，一次展开可见全部已保存的站点源，点选后走与管理页相同的
   确认 → api.lineSet → 清登录态 → hg:line-changed 链路（src/sourceSwitch.tsx）。
   只列用户已保存的源，不探测、不访问新地址、不自动切换。 */

function CheckText({ check }: { check?: SourceCheck }) {
  if (!check) return <span className="text-[10.5px] text-dim">未检测</span>;
  const text = check.ok ? `${check.ms}ms` : check.status ? `HTTP ${check.status}` : "不可用";
  return <span className={`text-[10.5px] font-semibold tabular-nums ${check.ok ? "text-mint" : "text-danger"}`}>{text}</span>;
}

export default function SourcePicker({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const { sources, sourceChecks, push } = useStore();
  const { base, setBase, error } = useCurrentSource();
  const { switching, doSwitch } = useSourceSwitch();
  const [open, setOpenRaw] = useState(false);
  const [confirmFor, setConfirmFor] = useState<SourceEntry | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const setOpen = (v: boolean) => setOpenRaw(v);
  const close = () => setOpen(false);
  /* 安卓系统返回：先收起下拉（确认框由 Modal 自己入栈） */
  useBackLayer(open, close);
  /* 展开或确认中告诉宿主（播放页据此保持控件可见、不计闲置） */
  const openCb = useRef(onOpenChange);
  openCb.current = onOpenChange;
  useEffect(() => { openCb.current?.(open || !!confirmFor); }, [open, confirmFor]);
  useEffect(() => () => openCb.current?.(false), []);
  useEffect(() => {
    if (!open) return;
    panelRef.current?.querySelector<HTMLButtonElement>("[role=option][aria-selected=true], [role=option]")?.focus();
  }, [open]);

  const current = sources.find((e) => e.url === base) || null;
  const label = base ? (current ? sourceName(current) : hostOf(base)) : error ? "视频源" : "读取中…";
  const ordered = [...sources.filter((e) => e.pinned), ...sources.filter((e) => !e.pinned)];

  const pick = (e: SourceEntry) => {
    if (e.url === base || switching) return;
    setOpenRaw(false);
    setConfirmFor(e);
  };
  const confirm = async (e: SourceEntry) => {
    const next = await doSwitch(e, base);
    if (next) { setBase(next); setConfirmFor(null); }
    // 失败：Toast 已给原因，确认框保留，当前源不变
  };

  return (
    <div className="relative pointer-events-auto" data-source-picker=""
      onKeyDown={(ev) => { if (ev.key === "Escape" && open) { ev.stopPropagation(); close(); btnRef.current?.focus(); } }}>
      <button ref={btnRef} type="button" onClick={() => setOpen(!open)} disabled={switching}
        aria-haspopup="listbox" aria-expanded={open} aria-label={`视频源：${label}，点按切换`}
        className="h-9 max-w-[52vw] pl-2.5 pr-2 rounded-full flex items-center gap-1.5 hg-chip backdrop-blur-md elev-1 text-[12.5px] font-semibold pressable disabled:opacity-60">
        <IGlobe size={14} className="shrink-0 opacity-85" />
        <span className="truncate">{switching ? "切换中…" : label}</span>
        <IChevronDown size={14} className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <>
          {/* 只在展开时出现的透明遮罩：点空白收起；收起后不留任何拦截层 */}
          <div className="fixed inset-0 z-[60]" onPointerDown={(ev) => { ev.preventDefault(); close(); }} />
          <div ref={panelRef} role="listbox" aria-label="选择视频源"
            className="absolute left-0 top-full mt-2 z-[61] w-[min(300px,calc(100vw-24px))] rounded-(--r-md) bg-s2 elev-3 overflow-hidden a-fade">
            <div className="px-3.5 pt-3 pb-2 text-[11px] text-dim">视频源 · 共 {sources.length} 个</div>
            <div className="max-h-[50vh] scroll-y divide-y divide-s3">
              {ordered.map((e) => {
                const isCur = e.url === base;
                return (
                  <button key={e.id} type="button" role="option" aria-selected={isCur} disabled={switching}
                    onClick={() => pick(e)}
                    className={`w-full flex items-center gap-2 px-3.5 py-2.5 text-left pressable disabled:opacity-60 ${isCur ? "bg-s3/70" : ""}`}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 text-[12.5px] text-on">
                        <span className="truncate">{sourceName(e)}</span>
                        {isCur && <><ICheck size={13} className="text-mint shrink-0" /><span className="text-[10px] text-mint shrink-0">使用中</span></>}
                      </div>
                      <div className="text-[10.5px] text-mut truncate mt-0.5">{hostOf(e.url)}{e.group ? ` · ${e.group}` : ""}</div>
                    </div>
                    <CheckText check={sourceChecks[e.url]} />
                  </button>
                );
              })}
            </div>
            {sources.length <= 1 && (
              <div className="px-3.5 py-2 text-[10.5px] text-dim bg-s1/40">可在管理中添加同后台的镜像地址</div>
            )}
            <button type="button" onClick={() => { close(); push({ kind: "sources" }); }}
              className="w-full flex items-center justify-between px-3.5 h-11 text-[12.5px] font-semibold text-primary border-t border-s3 pressable">
              管理视频源<IChevR size={14} />
            </button>
          </div>
        </>
      )}

      {/* 确认框挂到 body：播放根节点 overflow-hidden / 旋转舞台不会裁剪它 */}
      {typeof document !== "undefined" && createPortal(
        <SwitchConfirm entry={confirmFor} check={confirmFor ? sourceChecks[confirmFor.url] : undefined} busy={switching}
          onCancel={() => setConfirmFor(null)} onConfirm={(e) => void confirm(e)} />,
        document.body,
      )}
    </div>
  );
}
