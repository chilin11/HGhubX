/* 视频源切换的唯一链路：管理页（Sources）与顶部下拉（SourcePicker）共用。
 *
 * - 当前源以 Rust line_state().base 为准，不在前端另存；
 * - 切换只走 api.lineSet（Rust 端仍按 validate_base 最终校验，地址变化时清会话）；
 * - 成功：前端清登录态 → Toast → 派发 hg:line-changed（store 递增 lineEpoch、关闭旧源内容页，
 *   首页/分类按新源重载）；失败：Toast 原因，保持原源，不派发事件；
 * - 进程内同一时刻只允许一次切换，管理页与顶部下拉互斥，避免重复触发。 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, hostOf } from "./api";
import { useStore } from "./store";
import { tracePlayback } from "./playbackDiagnostics";
import { Modal } from "./components/ui";
import { sourceName, type SourceCheck, type SourceEntry } from "./sources";

/* —— 进程内切换锁（跨组件） —— */
let switchingNow = false;
const listeners = new Set<() => void>();
const setSwitchingNow = (v: boolean) => { switchingNow = v; listeners.forEach((fn) => fn()); };
export const useSwitchingNow = () =>
  useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => switchingNow);

/** 当前视频源（Rust line_state().base）；切源后自动重读 */
export function useCurrentSource() {
  const { lineEpoch } = useStore();
  const [base, setBase] = useState<string | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(true);
  /* 挂载时置回 true：StrictMode/重挂载会先 cleanup 再跑 effect，
     只写 return 里的置 false 会让它永久为 false，异步回调整体失效。 */
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const refresh = useCallback(() => {
    setError("");
    api.lineState()
      .then((st) => { if (alive.current) setBase(st.base); })
      .catch((e) => { if (alive.current) setError((e as Error).message || "读取视频源失败"); });
  }, []);
  useEffect(refresh, [refresh, lineEpoch]);
  return { base, setBase, error, refresh };
}

/** 执行一次手动切换。返回规整后的新地址；失败返回 null（已 Toast 原因，保持原源）。 */
export function useSourceSwitch() {
  const { toast, user, setUser } = useStore();
  const switching = useSwitchingNow();
  const doSwitch = useCallback(async (entry: SourceEntry, prev: string | null): Promise<string | null> => {
    if (switchingNow || entry.url === prev) return null;
    setSwitchingNow(true);
    try {
      const next = await api.lineSet(entry.url);
      tracePlayback("line.manual", { line: hostOf(next), prev: hostOf(prev || ""), ok: true });
      // Rust 在地址变化时已清空会话；前端同步清掉登录态，旧源凭据不跟随
      const hadUser = !!user;
      if (next !== prev) setUser(null);
      toast(`已切换到 ${sourceName(entry)}${hadUser ? "，需要重新登录" : ""}`, "ok");
      // 旧源的首页、分类、播放页数据一律作废，按新源重新加载
      window.dispatchEvent(new Event("hg:line-changed"));
      return next;
    } catch (e) {
      tracePlayback("line.manual", { line: hostOf(entry.url), ok: false, err: (e as Error).message });
      toast((e as Error).message || "切换失败，已保持原视频源", "info");
      return null;
    } finally {
      setSwitchingNow(false);
    }
  }, [toast, user, setUser]);
  return { switching, doSwitch };
}

/** 切换确认框：管理页与顶部下拉共用同一文案与警示 */
export function SwitchConfirm({ entry, check, busy, onCancel, onConfirm }: {
  entry: SourceEntry | null; check?: SourceCheck; busy: boolean;
  onCancel: () => void; onConfirm: (e: SourceEntry) => void;
}) {
  const switching = useSwitchingNow();
  return (
    <Modal open={!!entry} onClose={() => { if (!switching) onCancel(); }} width={340}>
      {entry && (
        <div className="p-5">
          <div className="text-[14.5px] font-bold text-on">切换到 {sourceName(entry)}？</div>
          <p className="text-[12px] text-mut leading-relaxed mt-2">切换后需要重新登录，首页和分类会重新加载，当前播放会停止。</p>
          {(!check || !check.ok) && (
            <p className="text-[11.5px] text-danger mt-2">
              {check ? `最近检测：不可用${check.status ? `（HTTP ${check.status}）` : ""}` : "尚未检测"}
            </p>
          )}
          <div className="flex gap-2 mt-5">
            <button onClick={onCancel} disabled={switching} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on/80 pressable disabled:opacity-60">取消</button>
            <button onClick={() => onConfirm(entry)} disabled={busy || switching}
              className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12.5px] font-semibold text-on-primary pressable disabled:opacity-60">
              {switching ? "切换中…" : "切换"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
