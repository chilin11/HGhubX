import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, platform as envPlatform } from "./api";
import { isStrictSecurity, setStrictSecurity as setHtmlStrictSecurity } from "./html";
import { HG_CATEGORIES, ProtocolProvider, fetchProtocol, type ProtocolInfo } from "./protocol";
import { normalizeChecks, normalizeSources, type SourceCheck, type SourceEntry } from "./sources";
import type { User } from "./types";

export type Platform = "android" | "ios" | "windows" | "macos" | "linux";
export type Theme = "dark" | "light";
export type Tab = "home" | "search" | "category" | "profile";

/** 播放页上下文：ids 是来源列表，index 是当前条目。 */
export type FeedContext = {
  kind: "feed";
  key: string;
  videoIds: string[];
  index: number;
  title: string;
  source: string;
  feedKind?: "video" | "post";
  /** 从观看记录续播：起始集数与秒数 */
  startEp?: number;
  startTime?: number;
};

export type Page =
  | FeedContext
  | { kind: "channel"; key: string; cate: string; name: string }
  | { kind: "ranks"; key: string }
  | { kind: "settings"; key: string }
  | { kind: "posts"; key: string }
  | { kind: "post"; key: string; id: number }
  | { kind: "topics"; key: string }
  | { kind: "topic"; key: string; slug: string; name: string }
  | { kind: "tags"; key: string }
  | { kind: "tag"; key: string; tag: string; name: string }
  | { kind: "following"; key: string }
  | { kind: "user"; key: string; id: number; name?: string }
  /** 自有本地素材播放页：唯一可开启水印处理的入口 */
  | { kind: "owned"; key: string }
  /** 视频源管理（站点源 + 预留插件源） */
  | { kind: "sources"; key: string };

export type PageInput =
  | { kind: "feed"; videoIds: string[]; index: number; title: string; source?: string; feedKind?: "video" | "post"; startEp?: number; startTime?: number }
  | { kind: "channel"; cate: string; name: string }
  | { kind: "ranks" }
  | { kind: "settings" }
  | { kind: "posts" }
  | { kind: "post"; id: number }
  | { kind: "topics" }
  | { kind: "topic"; slug: string; name: string }
  | { kind: "tags" }
  | { kind: "tag"; tag: string; name: string }
  | { kind: "following" }
  | { kind: "user"; id: number; name?: string }
  | { kind: "owned" }
  | { kind: "sources" };

export type Toast = {
  id: number;
  msg: string;
  icon?: "ok" | "heart" | "star" | "info";
  /** 线路切换专用的结构化内容，有这个就不看 msg */
  line?: { region: "cn" | "intl"; host: string; ms: number };
};

/** 观看记录：看到第几集、第几秒（`dur` 用来判断是否已看完） */
export type WatchProgress = { id: string; ep: number; t: number; dur: number; at: number };

type Persist = {
  likes: string[];
  favs: string[];
  history: WatchProgress[];
  follows: number[];
  muted: boolean;
  muteOnStartup: boolean;
  volume: number;
  searchHist: string[];
  /** 上下划切集：多集短剧上下滑就换集，而不是换下一部 */
  swipeEp: boolean;
  /** 优先高清：有 HEVC 就用 HEVC，播不了自动回退标准 */
  preferHevc: boolean;
  /** 播放控件闲置自动淡化的秒数：0=关闭 */
  idleSecs: IdleSecs;
  /** 淡化时的透明度百分比（10–90），不透明度 = 1 - 值/100 */
  idleTransparency: number;
  /** 视频源列表（站点源）；当前源以 Rust line_state().base 为准，不在这里另存 */
  sources: SourceEntry[];
  /** 每个地址最近一次检测结果 */
  sourceChecks: Record<string, SourceCheck>;
  /** 启动时打开的页面（下次启动生效；无效旧值回到首页） */
  startupTab: Tab;
};

export const TABS: Tab[] = ["home", "search", "category", "profile"];
const validTab = (t: unknown): Tab => (TABS.includes(t as Tab) ? (t as Tab) : "home");

export type IdleSecs = 0 | 3 | 5 | 10;
export const IDLE_CHOICES: IdleSecs[] = [0, 3, 5, 10];
const clampTransparency = (n: unknown) => {
  const v = Math.round(Number(n) / 5) * 5;
  return Number.isFinite(v) ? Math.min(90, Math.max(10, v)) : 60;
};

const LS = "hghub_app_v1";
const DEFAULTS: Persist = {
  likes: [], favs: [], history: [], follows: [],
  muted: true, muteOnStartup: true, volume: 0.7, searchHist: [], swipeEp: true, preferHevc: false,
  idleSecs: 3, idleTransparency: 60, sources: [], sourceChecks: {}, startupTab: "home",
};

/** 旧版本 history 是 number[]，读出来时升级成带进度的结构。
 *  id 统一转字符串：黄果 AI 是数字，thePorny 是字符串，两套记录要能共存。 */
function normalizeHistory(raw: unknown): WatchProgress[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchProgress[] = [];
  raw.forEach((item, i) => {
    if (typeof item === "number" || typeof item === "string") {
      out.push({ id: String(item), ep: 1, t: 0, dur: 0, at: Date.now() - i });
      return;
    }
    const h = item as Partial<WatchProgress> | null;
    if (h && (typeof h.id === "number" || typeof h.id === "string") && String(h.id)) {
      out.push({ id: String(h.id), ep: Number(h.ep) || 1, t: Number(h.t) || 0, dur: Number(h.dur) || 0, at: Number(h.at) || Date.now() - i });
    }
  });
  return out;
}

/** likes / favs 历史里可能存着数字 id，读出来统一成字符串。 */
function normalizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x) => typeof x === "number" || typeof x === "string")
    .map((x) => String(x))
    .filter((x) => x.length > 0);
}

function loadPersist(): Persist {
  try {
    const raw = localStorage.getItem(LS);
    if (!raw) return { ...DEFAULTS, sources: normalizeSources([]) };
    const p = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Persist>) };
    // 只在启动时应用；本次使用中取消静音不会关闭此偏好。
    const muteOnStartup = p.muteOnStartup !== false;
    /* 1.2.9 起上下划默认就是切集。老配置里 swipeEp 存的 false 是当年的默认值，
       不是用户主动关的，所以这里做一次性迁移；用户之后自己关掉不会再被改回来。 */
    let swipeEp = p.swipeEp !== false;
    try {
      if (localStorage.getItem("hghub_swipe_ep_v2") !== "1") {
        swipeEp = true;
        localStorage.setItem("hghub_swipe_ep_v2", "1");
      }
    } catch { /* ignore */ }
    const idleSecs = (IDLE_CHOICES as number[]).includes(Number(p.idleSecs)) ? (Number(p.idleSecs) as IdleSecs) : 3;
    return {
      ...p, swipeEp, muteOnStartup, muted: muteOnStartup || p.muted === true,
      likes: normalizeIdList(p.likes), favs: normalizeIdList(p.favs), history: normalizeHistory(p.history),
      idleSecs, idleTransparency: clampTransparency(p.idleTransparency),
      sources: normalizeSources(p.sources), sourceChecks: normalizeChecks(p.sourceChecks),
      startupTab: validTab(p.startupTab),
    };
  } catch {
    return { ...DEFAULTS, sources: normalizeSources([]) };
  }
}

function readTheme(): Theme {
  try {
    return localStorage.getItem("hghub_theme") === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("theme-light", theme === "light");
  document.documentElement.style.colorScheme = theme;
}

type Store = {
  platform: Platform;
  theme: Theme; setTheme: (t: Theme) => void;
  tab: Tab; setTab: (t: Tab) => void;
  stack: Page[]; push: (p: PageInput) => void; pop: () => void;
  user: User | null; setUser: (u: User | null) => void;
  loginOpen: boolean; setLoginOpen: (b: boolean) => void;
  logout: () => Promise<void>;
  likes: string[]; favs: string[]; history: WatchProgress[]; follows: number[];
  isLiked: (id: string) => boolean; isFav: (id: string) => boolean;
  toggleLikeLocal: (id: string) => boolean;
  toggleFavLocal: (id: string) => boolean;
  /** 记一条观看记录；`ep/t/dur` 省略时保留原进度，`ep` 变了就把进度归零 */
  addHistory: (id: string, ep?: number, t?: number, dur?: number) => void;
  clearHistory: () => void;
  toggleFollowLocal: (uid: number) => boolean;
  theater: boolean; setTheater: (v: boolean | ((p: boolean) => boolean)) => void;
  fs: boolean; setFs: (v: boolean | ((p: boolean) => boolean)) => void;
  /** 移动端「净屏」：只留画面，UI 全隐 */
  clean: boolean; setClean: (v: boolean | ((p: boolean) => boolean)) => void;
  muted: boolean; setMuted: (v: boolean | ((p: boolean) => boolean)) => void;
  muteOnStartup: boolean; setMuteOnStartup: (on: boolean) => void;
  swipeEp: boolean; setSwipeEp: (on: boolean) => void;
  preferHevc: boolean; setPreferHevc: (on: boolean) => void;
  volume: number; setVolume: (v: number) => void;
  searchHist: string[]; addSearch: (q: string) => void; clearSearchHist: () => void;
  strictSecurity: boolean; strictSecurityReady: boolean; securityPending: boolean; cliRelaxed: boolean; setStrictSecurity: (on: boolean) => Promise<void>;
  toasts: Toast[]; toast: (msg: string, icon?: Toast["icon"]) => void;
  /** 线路切换计数：变了就让列表页重挂载，重新拉一遍数据 */
  lineEpoch: number;
  idleSecs: IdleSecs; setIdleSecs: (s: IdleSecs) => void;
  startupTab: Tab; setStartupTab: (t: Tab) => void;
  idleTransparency: number; setIdleTransparency: (n: number) => void;
  sources: SourceEntry[]; setSources: (fn: (list: SourceEntry[]) => SourceEntry[]) => void;
  sourceChecks: Record<string, SourceCheck>; setSourceChecks: (fn: (m: Record<string, SourceCheck>) => Record<string, SourceCheck>) => void;
};

const Ctx = createContext<Store>(null as unknown as Store);
export const useStore = () => useContext(Ctx);
let seq = 0;

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [p, setP] = useState<Persist>(loadPersist);
  const [theme, setThemeState] = useState<Theme>(readTheme);
  /* 启动入口只在挂载时读取一次：改设置不影响当前导航，下次启动生效 */
  const [tab, setTabRaw] = useState<Tab>(() => p.startupTab);
  const [stack, setStack] = useState<Page[]>([]);
  const [user, setUser] = useState<User | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [lineEpoch, setLineEpoch] = useState(0);
  const [theater, setTheaterState] = useState(false);
  const [fs, setFsState] = useState(false);
  const [clean, setCleanState] = useState(false);
  const [strictSecurity, setStrictSecurityState] = useState<boolean>(isStrictSecurity);
  const [cliRelaxed, setCliRelaxed] = useState(false);
  const [strictSecurityReady, setStrictSecurityReady] = useState(false);
  const [securityPending, setSecurityPending] = useState(false);
  const toastSeq = useRef(0);

  useEffect(() => {
    applyTheme(theme);
    try { localStorage.setItem("hghub_theme", theme); } catch { /* ignore */ }
  }, [theme]);

  useEffect(() => {
    try { localStorage.setItem(LS, JSON.stringify(p)); } catch { /* ignore */ }
  }, [p]);

  useEffect(() => {
    api.boot()
      .then((r) => {
        if (r.user && (r.user as User).id) setUser(r.user as User);
        if (typeof r.strict_security === "boolean") {
          setStrictSecurityState(r.strict_security);
          setHtmlStrictSecurity(r.strict_security);
          setStrictSecurityReady(true);
        }
        setCliRelaxed(!!r.cli_relaxed);
      })
      .catch(() => { /* 离线也能用 */ });
  }, []);

  const setStrictSecurity = useCallback(async (on: boolean) => {
    if (!strictSecurityReady) throw new Error("安全设置尚未读取，请重新启动应用");
    setSecurityPending(true);
    try {
      const saved = await api.securitySet(on);
      setHtmlStrictSecurity(saved);
      setStrictSecurityState(saved);
    } finally {
      setSecurityPending(false);
    }
  }, [strictSecurityReady]);

  const toast = useCallback((msg: string, icon?: Toast["icon"]) => {
    const id = ++toastSeq.current;
    setToasts((t) => [...t.slice(-2), { id, msg, icon }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2200);
  }, []);
  /** 自动选线切换成功后由 `autoLine.ts` 派发，这里只负责显示 */
  useEffect(() => {
    const onLine = (e: Event) => {
      const d = (e as CustomEvent<{ region: "cn" | "intl"; host: string; ms: number }>).detail;
      if (!d) return;
      const id = ++toastSeq.current;
      setToasts((t) => [...t.slice(-2), { id, msg: "", line: d }]);
      window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3200);
    };
    window.addEventListener("hg:line", onLine);
    return () => window.removeEventListener("hg:line", onLine);
  }, []);
  /** 自动选线：主站和发布页上的镜像全都不通。
   *
   * 只说一次（60s 节流）——巡检本身 10s 一轮，不节流会一直弹。
   * 以前这种情况会悄悄切到 `.ai`（接口全 404），用户只看到「加载失败」，
   * 根本不知道是网络的事。
   */
  useEffect(() => {
    let last = 0;
    const onDown = () => {
      const now = Date.now();
      if (now - last < 60_000) return;
      last = now;
      const id = ++toastSeq.current;
      setToasts((t) => [...t.slice(-2), { id, msg: "线路全部不可用，请检查网络或代理", icon: "info" }]);
      window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3600);
    };
    window.addEventListener("hg:line-down", onDown);
    return () => window.removeEventListener("hg:line-down", onDown);
  }, []);
  /** 线路真的换了（自动、手切都算）：
   *
   * 旧数据全是在上一个域名上拉的，留着等于对着一条死链路。但各列表页只在
   * 挂载时拉一次，所以这里给一个递增的 key，让它们重挂载、重新请求。
   */
  useEffect(() => {
    /* 旧源的内容页（播放页、频道、帖子…）留着会继续拿旧源的 id 去新源请求：
       只保留设置与视频源这类非内容页，其余一并关闭。 */
    const bump = () => {
      setLineEpoch((n) => n + 1);
      setStack((s) => s.filter((pg) => pg.kind === "settings" || pg.kind === "sources"));
    };
    window.addEventListener("hg:line-changed", bump);
    return () => window.removeEventListener("hg:line-changed", bump);
  }, []);

  const setTab = useCallback((t: Tab) => { setTabRaw(t); setStack([]); }, []);
  const push = useCallback((pg: PageInput) => {
    setStack((s) => [...s, { ...pg, key: `p${++seq}` } as Page]);
  }, []);
  const pop = useCallback(() => setStack((s) => s.slice(0, -1)), []);

  const toggleLikeLocal = useCallback((id: string) => {
    let on = false;
    setP((s) => {
      on = !s.likes.includes(id);
      return { ...s, likes: on ? [id, ...s.likes] : s.likes.filter((x) => x !== id) };
    });
    return on;
  }, []);
  const toggleFavLocal = useCallback((id: string) => {
    let on = false;
    setP((s) => {
      on = !s.favs.includes(id);
      return { ...s, favs: on ? [id, ...s.favs] : s.favs.filter((x) => x !== id) };
    });
    return on;
  }, []);
  const toggleFollowLocal = useCallback((uid: number) => {
    let on = false;
    setP((s) => {
      on = !s.follows.includes(uid);
      return { ...s, follows: on ? [uid, ...s.follows] : s.follows.filter((x) => x !== uid) };
    });
    return on;
  }, []);
  const addHistory = useCallback((id: string, ep?: number, t?: number, dur?: number) => {
    if (!id) return;
    setP((s) => {
      const prev = s.history.find((x) => x.id === id);
      const epChanged = ep !== undefined && prev !== undefined && prev.ep !== ep;
      const entry: WatchProgress = {
        id,
        ep: ep ?? prev?.ep ?? 1,
        t: epChanged ? 0 : (t ?? prev?.t ?? 0),
        dur: dur ?? prev?.dur ?? 0,
        at: Date.now(),
      };
      return { ...s, history: [entry, ...s.history.filter((x) => x.id !== id)].slice(0, 80) };
    });
  }, []);
  const clearHistory = useCallback(() => setP((s) => ({ ...s, history: [] })), []);
  const addSearch = useCallback((q: string) => {
    const t = q.trim();
    if (!t) return;
    setP((s) => ({ ...s, searchHist: [t, ...s.searchHist.filter((x) => x !== t)].slice(0, 12) }));
  }, []);
  const clearSearchHist = useCallback(() => setP((s) => ({ ...s, searchHist: [] })), []);

  const logout = useCallback(async () => {
    try { await api.logout(); } catch { /* ignore */ }
    setUser(null);
    toast("已退出登录", "info");
  }, [toast]);

  const setTheater = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setTheaterState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
  }, []);

  const setFs = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setFsState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
    // 进出全屏/净屏时把「净屏」收掉，避免退出后 UI 还藏着
    setCleanState(false);
  }, []);

  const setClean = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setCleanState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
  }, []);

  const setMuted = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setP((s) => ({ ...s, muted: typeof v === "function" ? v(s.muted) : v }));
  }, []);
  const setMuteOnStartup = useCallback((on: boolean) => {
    setP((s) => ({ ...s, muteOnStartup: on }));
  }, []);
  const setSwipeEp = useCallback((on: boolean) => {
    setP((s) => ({ ...s, swipeEp: on }));
  }, []);
  const setPreferHevc = useCallback((on: boolean) => {
    setP((s) => ({ ...s, preferHevc: on }));
  }, []);
  const setStartupTab = useCallback((t: Tab) => {
    setP((s) => ({ ...s, startupTab: validTab(t) }));
  }, []);
  const setIdleSecs = useCallback((idleSecs: IdleSecs) => {
    setP((s) => ({ ...s, idleSecs }));
  }, []);
  const setIdleTransparency = useCallback((n: number) => {
    setP((s) => ({ ...s, idleTransparency: clampTransparency(n) }));
  }, []);
  const setSources = useCallback((fn: (list: SourceEntry[]) => SourceEntry[]) => {
    setP((s) => ({ ...s, sources: normalizeSources(fn(s.sources)) }));
  }, []);
  const setSourceChecks = useCallback((fn: (m: Record<string, SourceCheck>) => Record<string, SourceCheck>) => {
    setP((s) => ({ ...s, sourceChecks: normalizeChecks(fn(s.sourceChecks)) }));
  }, []);
  const setVolume = useCallback((v: number) => {
    const volume = Math.max(0, Math.min(1, v));
    setP((s) => ({ ...s, volume, muted: volume === 0 }));
  }, []);

  const value = useMemo<Store>(() => ({
    platform: envPlatform,
    theme, setTheme: setThemeState,
    tab, setTab, stack, push, pop,
    user, setUser, loginOpen, setLoginOpen, logout,
    likes: p.likes, favs: p.favs, history: p.history, follows: p.follows,
    isLiked: (id) => p.likes.includes(id),
    isFav: (id) => p.favs.includes(id),
    toggleLikeLocal, toggleFavLocal, toggleFollowLocal, addHistory, clearHistory,
    muted: p.muted, setMuted, volume: p.volume, setVolume, theater, setTheater, fs, setFs, clean, setClean,
    muteOnStartup: p.muteOnStartup, setMuteOnStartup,
    swipeEp: p.swipeEp, setSwipeEp,
    preferHevc: p.preferHevc, setPreferHevc,
    searchHist: p.searchHist, addSearch, clearSearchHist,
    strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity,
    toasts, toast, lineEpoch,
    idleSecs: p.idleSecs, setIdleSecs, startupTab: p.startupTab, setStartupTab, idleTransparency: p.idleTransparency, setIdleTransparency,
    sources: p.sources, setSources, sourceChecks: p.sourceChecks, setSourceChecks,
  }), [theme, tab, setTab, stack, push, pop, user, loginOpen, logout,
    p, toggleLikeLocal, toggleFavLocal, toggleFollowLocal, addHistory, clearHistory,
    setMuted, setMuteOnStartup, setSwipeEp, setPreferHevc, setVolume, addSearch, clearSearchHist, strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity,
    toasts, toast, lineEpoch, theater, setTheater, fs, setFs, clean, setClean,
    setIdleSecs, setIdleTransparency, setSources, setSourceChecks, setStartupTab]);

  /* 站点协议在这里读**一次**并下发 Context。
     播放器/列表是热路径，若各自 useProtocol() 会多出一次状态更新，
     足以让拿到首片后的 hls 实例被重建（表现为分片无限重试、stall 用例超时）。
     注意不能用 useProtocol()：它依赖 useStore()，在 AppProvider 内部会拿到 null。 */
  const [protocolValue, setProtocolValue] = useState<ProtocolInfo>(() => ({
    protocol: "hg", base: "", categories: HG_CATEGORIES, ready: false,
  }));
  useEffect(() => {
    let alive = true;
    void fetchProtocol().then((next) => {
      if (!alive) return;
      setProtocolValue((prev) =>
        prev.protocol === next.protocol && prev.base === next.base && prev.ready === next.ready ? prev : next,
      );
    });
    return () => { alive = false; };
  }, [lineEpoch]);

  return (
    <Ctx.Provider value={value}>
      <ProtocolProvider value={protocolValue}>{children}</ProtocolProvider>
    </Ctx.Provider>
  );
}
