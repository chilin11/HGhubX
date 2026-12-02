import { useEffect, useMemo, useRef, useState } from "react";
import { api, hostOf, isMobile, type LineProbe } from "../api";
import { useStore } from "../store";
import { copyText } from "../clipboard";
import { SwitchConfirm, useCurrentSource, useSourceSwitch } from "../sourceSwitch";
import { Empty, Modal, Sheet, Toggle } from "../components/ui";
import { IBack, ICheck, IGlobe } from "../icons";
import {
  GROUP_MAX, NOTE_MAX, ago, groupSources, protocolLabelOf, protocolOf, sourceId, sourceName, validateSourceUrl,
  type SourceCheck, type SourceEntry,
} from "../sources";

/* 视频源管理（站点源）：内置主站 + 用户添加的同后台镜像地址。
   只做手动切换（切换前确认），检测只用于显示、绝不自动切换；
   检测由 Rust 发起且不带任何登录凭据，6 条一组限制并发。 */

const CHUNK = 6;

function toCheck(r: LineProbe): SourceCheck {
  return { ok: r.ok, ms: r.ms, status: r.status, error: r.error, at: Date.now() };
}

function CheckLabel({ check, busy }: { check?: SourceCheck; busy: boolean }) {
  if (busy) return <span className="text-[11px] text-dim tabular-nums">…</span>;
  if (!check) return <span className="text-[11px] text-dim">—</span>;
  const timeout = !check.ok && !check.status && /超时|timed? ?out|timeout/i.test(check.error || "");
  const text = check.ok ? `${check.ms}ms` : check.status ? `HTTP ${check.status}` : timeout ? "超时" : "不可用";
  return (
    <span className={`text-[11px] font-semibold tabular-nums ${check.ok ? "text-mint" : "text-danger"}`}
      title={check.error || undefined}>{text}</span>
  );
}

export default function Sources({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { sources, setSources, sourceChecks, setSourceChecks, toast } = useStore();
  /* 当前源与切换链路与顶部下拉共用（src/sourceSwitch.tsx） */
  const { base, setBase, error: stateErr, refresh: readState } = useCurrentSource();
  const { switching, doSwitch: runSwitch } = useSourceSwitch();
  const [probing, setProbing] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [menuFor, setMenuFor] = useState<SourceEntry | null>(null);
  const [confirmFor, setConfirmFor] = useState<SourceEntry | null>(null);
  const [deleteFor, setDeleteFor] = useState<SourceEntry | null>(null);
  const [editing, setEditing] = useState<SourceEntry | "new" | null>(null);
  const [, setTick] = useState(0);
  const alive = useRef(true);
  /* 挂载时置回 true：StrictMode/重挂载会先 cleanup 再跑 effect，
     只写 return 里的置 false 会让它永久为 false，异步回调整体失效。 */
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  /* 相对时间每分钟刷新一次 */
  useEffect(() => { const t = window.setInterval(() => setTick((n) => n + 1), 60_000); return () => window.clearInterval(t); }, []);


  const current = useMemo(() => sources.find((e) => e.url === base) || null, [sources, base]);
  const busy = switching || !!progress || probing.size > 0;

  /** 检测：分组顺序发出（每组 ≤ 6 条并发），结果只写入「最近一次」，不切换 */
  const probe = async (urls: string[], batch: boolean) => {
    if (!urls.length || switching) return;
    setProbing((s) => new Set([...s, ...urls]));
    if (batch) setProgress({ done: 0, total: urls.length });
    let okCount = 0;
    try {
      for (let i = 0; i < urls.length; i += CHUNK) {
        const chunk = urls.slice(i, i + CHUNK);
        let res: LineProbe[] = [];
        try {
          res = await api.lineProbe(chunk);
        } catch (e) {
          res = chunk.map((url) => ({ url, ok: false, ms: 0, error: (e as Error).message || "检测失败" }));
        }
        if (!alive.current) return;
        okCount += res.filter((r) => r.ok).length;
        setSourceChecks((m) => {
          const next = { ...m };
          for (const r of res) next[r.url] = toCheck(r);
          return next;
        });
        setProbing((s) => { const n = new Set(s); chunk.forEach((u) => n.delete(u)); return n; });
        if (batch) setProgress({ done: Math.min(urls.length, i + chunk.length), total: urls.length });
      }
      if (batch) toast(`检测完成：可用 ${okCount} / ${urls.length}`, "ok");
    } finally {
      if (alive.current) {
        setProbing((s) => { const n = new Set(s); urls.forEach((u) => n.delete(u)); return n; });
        if (batch) setProgress(null);
      }
    }
  };

  const doSwitch = async (entry: SourceEntry) => {
    if (busy || entry.url === base) return;
    const next = await runSwitch(entry, base);
    if (next && alive.current) { setBase(next); setConfirmFor(null); }
  };

  const togglePin = (e: SourceEntry) => setSources((list) => list.map((x) => (x.id === e.id ? { ...x, pinned: !x.pinned } : x)));
  const remove = (e: SourceEntry) => {
    setSources((list) => list.filter((x) => x.id !== e.id || x.builtin || x.url === base));
    setSourceChecks((m) => { const n = { ...m }; delete n[e.url]; return n; });
    toast(`已删除 ${sourceName(e)}`, "info");
  };

  const groups = groupSources(sources);
  const userCount = sources.filter((e) => !e.builtin).length;
  const allUrls = sources.map((e) => e.url);

  const Row = ({ e, inPinned }: { e: SourceEntry; inPinned: boolean }) => {
    const isCur = e.url === base;
    const check = sourceChecks[e.url];
    return (
      <div className={`flex items-center gap-2 pl-3.5 pr-1 py-2 ${isCur ? "bg-s3/60" : ""}`}>
        <button type="button" onClick={() => { if (!isCur) setConfirmFor(e); }} disabled={busy && !isCur}
          className="flex-1 min-w-0 text-left pressable disabled:opacity-60" aria-label={isCur ? `${sourceName(e)}，使用中` : `切换到 ${sourceName(e)}`}>
          <div className="flex items-center gap-1.5 text-[12.5px] text-on">
            <span className="truncate">{sourceName(e)}</span>
            <span className="shrink-0 px-1.5 py-px rounded bg-s4 text-[9.5px] text-on/60">{protocolLabelOf(e.url)}</span>
            {isCur && <><ICheck size={13} className="text-mint shrink-0" /><span className="text-[10px] text-mint shrink-0">使用中</span></>}
          </div>
          <div className="text-[10.5px] text-mut truncate mt-0.5">
            {e.url}
            {inPinned && e.group && <span className="ml-1.5 px-1.5 py-px rounded bg-s4 text-[9.5px] text-on/70">{e.group}</span>}
          </div>
        </button>
        <div className="shrink-0 flex flex-col items-end">
          <CheckLabel check={check} busy={probing.has(e.url)} />
          {check && !probing.has(e.url) && <span className="text-[10.5px] text-dim">{ago(check.at)}</span>}
        </div>
        <button type="button" onClick={() => setMenuFor(e)} aria-label={`${sourceName(e)} 更多操作`}
          className="shrink-0 w-11 h-11 flex items-center justify-center text-mut text-[18px] leading-none pressable">⋯</button>
      </div>
    );
  };

  const menuBody = menuFor && (() => {
    const e = sources.find((x) => x.id === menuFor.id) || menuFor;
    const isCur = e.url === base;
    const item = "w-full text-left px-4 h-11 text-[13px] text-on pressable disabled:opacity-50";
    const close = () => setMenuFor(null);
    return (
      <div className="pb-2">
        <div className="px-4 pt-1 pb-2">
          <div className="text-[13.5px] font-bold text-on truncate">{sourceName(e)}</div>
          <div className="text-[10.5px] text-mut truncate">{e.url}</div>
        </div>
        <div className="divide-y divide-s3">
          <button className={item} disabled={isCur || busy} onClick={() => { close(); setConfirmFor(e); }}>{isCur ? "正在使用" : "使用此视频源"}</button>
          <button className={item} onClick={() => { togglePin(e); close(); }}>{e.pinned ? "取消置顶" : "置顶"}</button>
          <button className={item} onClick={() => { close(); setEditing(e); }}>编辑备注和分组</button>
          <button className={item} disabled={busy} onClick={() => { close(); void probe([e.url], false); }}>检测</button>
          <button className={item} onClick={() => { close(); copyText(e.url).then(() => toast("地址已复制", "ok")).catch(() => toast("复制失败", "info")); }}>复制地址</button>
          {!e.builtin && (
            <button className={`${item} text-danger`} disabled={isCur} onClick={() => { close(); setDeleteFor(e); }}>
              删除{isCur && <span className="block text-[10.5px] text-mut -mt-1">正在使用，先切换到其他视频源再删除</span>}
            </button>
          )}
        </div>
      </div>
    );
  })();

  const confirmCheck = confirmFor ? sourceChecks[confirmFor.url] : undefined;

  return (
    <div className="settings-page absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="flex items-center gap-2 px-3 py-2">
          <button onClick={onBack} aria-label="返回" className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
          <div className="flex-1 min-w-0">
            <div className="text-[17px] font-bold text-on leading-tight">视频源</div>
            <div className="text-[10.5px] text-mut truncate">当前：{base ? (current ? sourceName(current) : hostOf(base)) : stateErr ? "读取失败" : "读取中…"}</div>
          </div>
          <button type="button" onClick={() => void probe(allUrls, true)} disabled={busy || !allUrls.length}
            className="shrink-0 h-9 px-3 rounded-(--r-ctl) text-[12px] font-semibold text-primary pressable disabled:opacity-50">
            {progress ? `检测中 ${progress.done}/${progress.total}` : "全部检测"}
          </button>
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-3 pb-10">
        <div className={wide ? "max-w-[720px] mx-auto" : ""}>
          {stateErr && base === null ? (
            <Empty icon={<IGlobe size={26} />} title="读取视频源失败" sub={stateErr} action="重试" onAction={readState} />
          ) : (
            <>
              {/* 当前源卡片 */}
              {base && (
                <div className="rounded-(--r-md) bg-s2 p-3.5 flex items-center gap-3">
                  <span className="w-9 h-9 rounded-full bg-s3 flex items-center justify-center text-primary shrink-0"><IGlobe size={17} /></span>
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] font-semibold text-on truncate">{current ? sourceName(current) : hostOf(base)}</div>
                    <div className="text-[10.5px] text-mut truncate">{base}</div>
                    <div className="text-[10.5px] mt-0.5 flex items-center gap-1.5">
                      <CheckLabel check={sourceChecks[base]} busy={probing.has(base)} />
                      <span className="text-dim">{sourceChecks[base] ? `最近检测 · ${ago(sourceChecks[base].at)}` : "尚未检测"}</span>
                    </div>
                  </div>
                  <button type="button" onClick={() => void probe([base], false)} disabled={busy}
                    className="shrink-0 h-8 px-3 rounded-(--r-sm) bg-s4 text-[11.5px] text-on/85 pressable disabled:opacity-50">检测</button>
                </div>
              )}

              {groups.map((g) => (
                <div key={g.title}>
                  <div className="text-[10.5px] font-semibold text-dim tracking-wide px-1 mt-4 mb-1.5">{g.title}</div>
                  <div className="rounded-(--r-md) bg-s2 divide-y divide-s3 overflow-hidden">
                    {g.items.map((e) => <Row key={e.id} e={e} inPinned={g.title === "置顶"} />)}
                  </div>
                </div>
              ))}

              {userCount === 0 && (
                <div className="mt-4 rounded-(--r-md) bg-s2/60 px-3.5 py-3 text-[11.5px] text-mut">可添加镜像地址作为备用视频源</div>
              )}

              <button type="button" onClick={() => setEditing("new")}
                className="mt-4 w-full h-11 rounded-(--r-ctl) bg-primary text-on-primary text-[13px] font-semibold pressable">+ 添加视频源</button>
              <div className="text-[10.5px] text-dim leading-relaxed px-1 mt-2">
                目前支持同一后台的站点或镜像地址。插件视频源将在后续版本支持。检测只显示结果，不会自动切换。
              </div>
            </>
          )}
        </div>
      </div>

      {/* ⋯ 操作：移动端底部抽屉，桌面弹窗 */}
      {isMobile
        ? <Sheet open={!!menuFor} onClose={() => setMenuFor(null)}>{menuBody}</Sheet>
        : <Modal open={!!menuFor} onClose={() => setMenuFor(null)} width={340}>{menuBody}</Modal>}

      {/* 切换确认 */}
      <SwitchConfirm entry={confirmFor} check={confirmCheck} busy={busy}
        onCancel={() => setConfirmFor(null)} onConfirm={(e) => void doSwitch(e)} />

      {/* 删除确认 */}
      <Modal open={!!deleteFor} onClose={() => setDeleteFor(null)} width={320}>
        {deleteFor && (
          <div className="p-5">
            <div className="text-[14.5px] font-bold text-on">删除 {sourceName(deleteFor)}？</div>
            <p className="text-[12px] text-mut mt-2 break-all">{deleteFor.url}</p>
            <div className="flex gap-2 mt-5">
              <button onClick={() => setDeleteFor(null)} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on/80 pressable">取消</button>
              <button onClick={() => { remove(deleteFor); setDeleteFor(null); }}
                className="flex-1 h-9 rounded-(--r-ctl) bg-danger text-[12.5px] font-semibold text-white pressable">删除</button>
            </div>
          </div>
        )}
      </Modal>

      <SourceEditor
        editing={editing}
        sources={sources}
        onClose={() => setEditing(null)}
        onSave={(entry, isNew) => {
          setSources((list) => (isNew ? [...list, entry] : list.map((x) => (x.id === entry.id ? entry : x))));
          setEditing(null);
          if (isNew) { toast(`已添加 ${sourceName(entry)}`, "ok"); void probe([entry.url], false); }
        }}
      />
    </div>
  );
}

/* 添加 / 编辑：地址失焦时校验，首次失焦后改为实时校验；错误显示在输入框正下方 */
function SourceEditor({ editing, sources, onClose, onSave }: {
  editing: SourceEntry | "new" | null;
  sources: SourceEntry[];
  onClose: () => void;
  onSave: (e: SourceEntry, isNew: boolean) => void;
}) {
  const isNew = editing === "new";
  const entry = editing && editing !== "new" ? editing : null;
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const [group, setGroup] = useState("");
  const [pinned, setPinned] = useState(false);
  const [touched, setTouched] = useState(false);
  /* Rust 最终校验（与切换同一函数）返回的错误；改地址或重新打开即清除 */
  const [nativeErr, setNativeErr] = useState("");
  const [saving, setSaving] = useState(false);
  const openSeq = useRef(0);
  const noteRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) return;
    setUrl(entry?.url || "");
    setNote(entry?.note || "");
    setGroup(entry?.group || "");
    setPinned(!!entry?.pinned);
    setTouched(false);
    setNativeErr("");
    setSaving(false);
    openSeq.current += 1;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const existing = sources.filter((s) => s.id !== entry?.id).map((s) => s.url);
  const check = isNew ? validateSourceUrl(url, existing) : ({ ok: true, url: entry?.url || "" } as const);
  const fieldErr = isNew ? ((touched && !check.ok && check.error) || nativeErr) : "";
  const showErr = !!fieldErr;
  const groupsUsed = [...new Set(sources.map((s) => s.group).filter(Boolean))];
  const noteLen = Array.from(note).length;
  const groupLen = Array.from(group).length;
  const valid = check.ok && noteLen <= NOTE_MAX && groupLen <= GROUP_MAX;

  /* 移动端软键盘：把聚焦的输入框滚到可见区域 */
  const reveal = (e: React.FocusEvent<HTMLInputElement>) => {
    const el = e.currentTarget;
    window.setTimeout(() => { try { el.scrollIntoView({ block: "center", behavior: "smooth" }); } catch { /* ignore */ } }, 250);
  };

  /* 保存：前端规则先给即时提示；新地址再走 Rust 最终校验（纯本地、不发请求、不带凭据）。
     不通过就把错误放在地址字段下，不写入列表，也不切换当前视频源。 */
  const save = async () => {
    setTouched(true);
    if (!valid || !check.ok || saving) return;
    if (entry) {
      onSave({ ...entry, note: note.trim(), group: group.trim(), pinned }, false);
      return;
    }
    const seq = openSeq.current;
    setSaving(true);
    setNativeErr("");
    try {
      const origin = await api.lineValidate(check.url);
      if (seq !== openSeq.current) return;
      if (existing.includes(origin)) { setNativeErr("该地址已在列表中"); return; }
      onSave({ id: sourceId(origin), kind: "site", url: origin, builtin: false, note: note.trim(), group: group.trim(), pinned, addedAt: Date.now() }, true);
    } catch (e) {
      if (seq === openSeq.current) setNativeErr((e as Error).message || "地址校验失败");
    } finally {
      if (seq === openSeq.current) setSaving(false);
    }
  };

  const input = "w-full h-10 px-3 rounded-(--r-sm) bg-s2 text-[13px] text-on outline-none focus:ring-2 focus:ring-[var(--p-primary)]";

  return (
    <Modal open={!!editing} onClose={onClose} width={380}>
      <div className="p-5 max-h-[86vh] scroll-y">
        <div className="text-[14.5px] font-bold text-on">{isNew ? "添加视频源" : "编辑视频源"}</div>

        <label className="block text-[11px] text-mut mt-4 mb-1">地址</label>
        <input value={url} readOnly={!isNew} inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false}
          placeholder="https://example.com" aria-invalid={showErr} aria-describedby="src-url-err"
          onChange={(e) => { setUrl(e.target.value); setNativeErr(""); }} onBlur={() => setTouched(true)} onFocus={reveal}
          className={`${input} ${!isNew ? "opacity-70" : ""} ${showErr ? "ring-2 ring-[var(--p-danger,#e5484d)]" : ""}`} />
        {showErr && (
          <div id="src-url-err" role="alert" className="text-[11px] text-danger mt-1">
            {fieldErr}
            {!check.ok && check.fix && (
              <button type="button" onClick={() => setUrl(check.fix!)} className="ml-2 text-primary underline pressable">改为 {check.fix}</button>
            )}
          </div>
        )}
        <div className="text-[10.5px] text-dim mt-1">
          自定义地址不会携带登录凭据，仅添加你信任的地址。
        </div>
        {check.ok && (
          <div className="text-[10.5px] text-mut mt-1.5 flex items-center gap-1.5">
            <span className="shrink-0 px-1.5 py-px rounded bg-s4 text-[9.5px] text-on/60">{protocolLabelOf(check.url)}</span>
            <span>
              {protocolOf(check.url) === "theporny"
                ? "单片视频源（thePorny 同模板），无选集、无评论、无榜单"
                : "短剧源（黄果 AI 同后台），支持选集与登录"}
            </span>
          </div>
        )}

        <label className="flex items-center justify-between text-[11px] text-mut mt-4 mb-1">
          <span>备注（选填）</span><span className={`tabular-nums ${noteLen > NOTE_MAX ? "text-danger" : ""}`}>{noteLen}/{NOTE_MAX}</span>
        </label>
        <input ref={noteRef} value={note} maxLength={NOTE_MAX * 2} onChange={(e) => setNote(e.target.value)} onFocus={reveal}
          placeholder="例如：家里网络" className={input} />

        <label className="flex items-center justify-between text-[11px] text-mut mt-4 mb-1">
          <span>分组（选填）</span><span className={`tabular-nums ${groupLen > GROUP_MAX ? "text-danger" : ""}`}>{groupLen}/{GROUP_MAX}</span>
        </label>
        <input value={group} maxLength={GROUP_MAX * 2} onChange={(e) => setGroup(e.target.value)} onFocus={reveal}
          placeholder="例如：备用" className={input} />
        {groupsUsed.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-2">
            {groupsUsed.map((g) => (
              <button key={g} type="button" onClick={() => setGroup(g)}
                className={`h-7 px-2.5 rounded-full text-[11px] pressable ${group === g ? "bg-primary text-on-primary" : "bg-s2 text-on/80"}`}>{g}</button>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between mt-4">
          <span className="text-[12.5px] text-on">置顶</span>
          <Toggle on={pinned} onChange={setPinned} label="置顶" />
        </div>

        <div className="flex gap-2 mt-5">
          <button onClick={onClose} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on/80 pressable">取消</button>
          <button onClick={() => void save()} disabled={!valid || saving || !!nativeErr}
            className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12.5px] font-semibold text-on-primary pressable disabled:opacity-50">{saving ? "校验中…" : "保存"}</button>
        </div>
      </div>
    </Modal>
  );
}
