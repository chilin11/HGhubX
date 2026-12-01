/* 控件闲置阶段：visible → faded → hidden。
 *
 * 首页 Feed 在 active 时发布阶段，底部 TabBar 读取同一阶段与透明度。
 * 用独立的外部 store，而不是放进全局 Context：阶段每几秒变一次，
 * 不能让所有页面跟着重渲染。 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

export type IdlePhase = "visible" | "faded" | "hidden";

let homePhase: IdlePhase = "visible";
const listeners = new Set<() => void>();
export function setHomePhase(p: IdlePhase) {
  if (p === homePhase) return;
  homePhase = p;
  listeners.forEach((fn) => fn());
}
export const useHomePhase = () =>
  useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => homePhase);

/** 两段式闲置计时。`paused` 为真时保持 visible、不计时；`secs` 为 0 表示关闭自动闲置。
 *  hidden 后再过 `FADE_TO_HIDE_MS` 隐藏。返回当前阶段与「活动」回调。 */
export const FADE_TO_HIDE_MS = 3000;
export function useIdlePhase(secs: number, paused: boolean) {
  const [phase, setPhase] = useState<IdlePhase>("visible");
  const timers = useRef<number[]>([]);
  const clear = () => { timers.current.forEach((t) => window.clearTimeout(t)); timers.current = []; };
  const arm = useCallback(() => {
    clear();
    if (!secs || paused) return;
    timers.current.push(window.setTimeout(() => setPhase("faded"), secs * 1000));
    timers.current.push(window.setTimeout(() => setPhase("hidden"), secs * 1000 + FADE_TO_HIDE_MS));
  }, [secs, paused]);
  /** 任何用户活动：恢复 visible 并重新计时 */
  const wake = useCallback(() => { setPhase("visible"); arm(); }, [arm]);
  /** 手动隐藏（全屏下单击）：直接进入 hidden，不计时 */
  const hideNow = useCallback(() => { clear(); setPhase("hidden"); }, []);
  useEffect(() => { setPhase("visible"); arm(); return clear; }, [arm]);
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === "visible") wake(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [wake]);
  return { phase, wake, hideNow };
}
