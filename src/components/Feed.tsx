import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api, cover, fmt, fmtTime, isMobile, logLine, mediaUrl } from "../api";
import type { Detail, Episode, Post, VideoCard } from "../types";
import { useStore } from "../store";
import { Avatar, Img, Sheet } from "./ui";
import VideoSurface, { type VideoHandle } from "./VideoSurface";
import PlayerControls from "./PlayerControls";
import PlaybackLock from "./PlaybackLock";
import SourcePicker from "./SourcePicker";
import { ArticlePanel, CommentsPanel, EpisodesPanel } from "./Panels";
import { RowCard } from "./cards";
import { pushBack, pushBackGuard } from "../back";
import { setHomePhase, useIdlePhase, type IdlePhase } from "../idlePhase";
import { copyText } from "../clipboard";
import { tracePlayback } from "../playbackDiagnostics";
import {
  IBack, IBoltF, IChevR, IChevronDown, IChevronUp, IClose, ICommentF, ICompress, IExpand, IFileText, IHeart, IHeartF,
  ILink, IList, ILockF, INext, IPauseF, IPlayF, ISearch, IStar, IStarF, IVertSwap, IVol, IVolMute,
} from "../icons";
import "../playback-redesign.css";
import { useCaps } from "../protocol";

type Props = {
  videoIds: string[];
  startIndex?: number;
  title?: string;
  mode: "home" | "context";
  kind?: "video" | "post";
  active: boolean;
  bottomInset: number;
  onBack?: () => void;
  onNearEnd?: () => void;
  /** 从观看记录续播：起始集数与秒数 */
  startEp?: number;
  startTime?: number;
  /** 首页翻页失败：到最后一条时显示「加载更多失败 · 点按重试」 */
  moreError?: string;
  onRetryMore?: () => void;
};

/** 长按倍速档位 */
const HOLD_RATES = [1.5, 2, 2.5, 3];
const fmtX = (r: number) => r.toFixed(1);
const buzz = (ms: number) => { try { navigator.vibrate?.(ms); } catch { /* ignore */ } };

const RATES = [1, 1.25, 1.5, 2];

const stripHtml = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

export default function Feed({ videoIds, startIndex = 0, title = "", mode, kind = "video", active, bottomInset, onBack, onNearEnd, startEp, startTime, moreError, onRetryMore }: Props) {
  const store = useStore();
  const { isLiked, isFav, toggleLikeLocal, toggleFavLocal, toggleFollowLocal, muted, setMuted, volume, setVolume, toast, addHistory, user, setLoginOpen, swipeEp, setSwipeEp, preferHevc, setPreferHevc, idleSecs, idleTransparency } = store;
  const isDesktop = !isMobile;

  const boxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoHandle>(null);
  const [index, setIndex] = useState(startIndex);
  const [epMap, setEpMap] = useState<Record<string, number>>(() => (startEp ? { [videoIds[startIndex]]: startEp } : {}));
  const [details, setDetails] = useState<Record<string, Detail>>({});
  const [playUrls, setPlayUrls] = useState<Record<string, string>>({});
  const [hevcUrls, setHevcUrls] = useState<Record<string, string>>({});
  const [cards, setCards] = useState<Record<string, VideoCard>>({});
  const [posts, setPosts] = useState<Record<string, Post>>({});
  const [related, setRelated] = useState<VideoCard[]>([]);

  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [vsize, setVsize] = useState({ w: 0, h: 0 });
  const [buffered, setBuffered] = useState(0);
  const [paused, setPaused] = useState(false);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [rate, setRate] = useState(1);
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState("");
  const [panel, setPanel] = useState<"episodes" | "comments" | "article" | "detail" | null>(null);
  const [descOpen, setDescOpen] = useState(false);
  /* 续播：拿到时长后再 seek 一次（只对进入时那一条生效） */
  const resumeRef = useRef<{ key: string; t: number } | null>(
    startTime && startTime > 1 ? { key: `${videoIds[startIndex]}:${startEp || 1}`, t: startTime } : null,
  );
  /* 观看进度：onTime 里节流写回 store，卸载时再兜一次 */
  const liveRef = useRef<{ id: string; ep: number; dur: number; t: number }>({ id: "", ep: 1, dur: 0, t: 0 });
  const lastSaveRef = useRef(0);
  const theater = store.theater;
  const setTheater = store.setTheater;
  /* 站点协议：thePorny 是单片视频（恒 1 集），不显示选集/切集入口。
     走 Context 只读订阅，避免播放器内部多一次状态更新（会把 hls 实例重建）。 */
  const caps = useCaps();
  const fs = store.fs;
  const clean = store.clean;
  const setClean = store.setClean;
  const setFs = store.setFs;

  const [fullscreen, setFullscreen] = useState(false);
  const [heartBurst, setHeartBurst] = useState(0);
  /* —— 移动端手势 —— */
  /* 长按倍速：holdRate 为长按中的档位；lockedRate 为上滑锁定的档位（在当前 Feed 内跨集保持） */
  const [holdRate, setHoldRate] = useState<number | null>(null);
  const holdSpeed = holdRate !== null;
  const [lockedRate, setLockedRate] = useState<number | null>(null);
  const speedLock = lockedRate !== null;
  const [lockArmed, setLockArmed] = useState(false);
  const holdRef = useRef(false);
  const lockArmedRef = useRef(false);
  const [scrub, setScrub] = useState<{ pct: number; target: number } | null>(null);
  const scrubTarget = useRef<number | null>(null);
  /* 进度条拖动 */
  const barRef = useRef<HTMLDivElement>(null);
  const barScrub = useRef(false);
  const [barPct, setBarPct] = useState<number | null>(null);
  /* 手势状态：坐标都是「播放器坐标」（CSS 旋转横屏时已换算） */
  const gesture = useRef<{
    x: number; y: number; t: number; timer: number | null; el: HTMLElement;
    mode: "idle" | "hold" | "scrub" | "pan"; base: number; width: number; playing: boolean;
    lastX: number; lastY: number;
    /* 长按调速：档位、锚点、方向与转折点；上滑锁定：本次长按的最低点 */
    tier: number; anchorX: number; peakX: number; dir: number; lowY: number; lowX: number;
  } | null>(null);
  /* 单击 / 双击判定：同区域、相距 ≤ 48px 才算双击 */
  const lastTapRef = useRef<{ timer: number | null; zone: string; x: number; y: number; phase: IdlePhase }>({ timer: null, zone: "", x: 0, y: 0, phase: "visible" });
  /* 双击 ±10 秒反馈：同侧在提示消失前再双击则累加 */
  const [seekFx, setSeekFx] = useState<{ side: "left" | "right"; secs: number; at: number; key: number } | null>(null);
  /* 系统是否真的转成了横屏（iOS 原生旋转后为 true） */
  const [vpLandscape, setVpLandscape] = useState(
    () => typeof window !== "undefined" && window.innerWidth > window.innerHeight,
  );
  /* 进出全屏过渡期多次续播，防止 iOS 把播放打断 */
  const keepAliveTimers = useRef<number[]>([]);
  /* 双指缩放：scale 1~4，平移跟手指 */
  const [zoom, setZoom] = useState({ s: 1, x: 0, y: 0, g: false });
  /* 竖屏下看横屏视频：contain = 完整显示，cover = 放大铺满 */
  const [portraitFit, setPortraitFit] = useState<"contain" | "cover">("contain");
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ d0: number; mx0: number; my0: number; s0: number; x0: number; y0: number } | null>(null);

  /* 取播放地址失败（与媒体加载失败分开）：重试要重新请求地址，而不是只调 play() */
  const [playErr, setPlayErr] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  /* 媒体失败重试：换 key 让播放组件重新加载片源 */
  const [mediaNonce, setMediaNonce] = useState(0);
  /* 控件闲置：visible → faded → hidden。暂停、面板、拖动、定位、错误、非活动、锁定时保持可见 */
  /* 顶部视频源下拉展开 / 确认中：控件保持可见 */
  const [pickerOpen, setPickerOpen] = useState(false);
  const idleHold = !active || paused || !!panel || barPct !== null || !!scrub || !!err || !!playErr || controlsLocked || pickerOpen;
  const { phase, wake, hideNow } = useIdlePhase(idleSecs, idleHold);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const idle = phase === "hidden";
  /* 首页：把阶段发布给底部 TabBar（同一阶段、同一透明度） */
  useEffect(() => { if (mode === "home") setHomePhase(active ? phase : "visible"); }, [mode, active, phase]);
  useEffect(() => () => { if (mode === "home") setHomePhase("visible"); }, [mode]);

  const curId = videoIds[index];
  const detail = details[curId];
  const curEp = epMap[curId] || 1;
  const playKey = `${curId}:${curEp}`;
  const mainUrl = playUrls[playKey] || "";
  const hevcUrl = hevcUrls[playKey] || "";
  const playUrl = preferHevc && hevcUrl ? hevcUrl : mainUrl;
  useEffect(() => { setZoom({ s: 1, x: 0, y: 0, g: false }); pinchRef.current = null; pointersRef.current.clear(); }, [playUrl]);
  useEffect(() => { videoRef.current?.trace("page.active", { active, view: mode, video_id: curId, episode: curEp }); }, [active, mode, curId, curEp]);
  const episodes = detail?.episodes || [];
  const post = posts[curId];

  /* 观看进度：onTime 里每 5 秒落一次；退出播放页时再用 liveRef 兜一次 */
  const onTimeTick = (t: number) => {
    liveRef.current = { id: curId, ep: curEp, dur: duration, t };
    setTime(t);
    const now = Date.now();
    if (duration > 0 && now - lastSaveRef.current > 5000) {
      lastSaveRef.current = now;
      addHistory(curId, curEp, t, duration);
    }
  };

  /* 拿到时长后再续播：只对进入时那一条生效，且不跳到片尾 */
  const onDurationTick = (d: number) => {
    setDuration(d);
    liveRef.current = { ...liveRef.current, dur: d };
    const r = resumeRef.current;
    if (r && r.key === playKey && r.t > 1 && (!d || r.t < d - 3)) {
      resumeRef.current = null;
      videoRef.current?.seek(r.t, "history_resume");
      setTime(r.t);
    }
  };

  /** 统一视图模型：短剧与吃瓜帖子共用同一套播放界面 */
  const meta = kind === "post"
    ? {
        title: post?.title || "",
        cover: post?.cover || "",
        desc: post?.content || post?.desc || "",
        author: "吃瓜",
        authorId: -1,
        tags: post?.tags || [],
        score: 0,
        like: 0,
        comment: 0,
        collect: 0,
        episodes: [] as Episode[],
      }
    : {
        title: detail?.title || cards[curId]?.title || "",
        cover: detail?.cover || cards[curId]?.cover || "",
        desc: detail?.description || "",
        author: detail?.author?.name || "HGhubX",
        authorId: detail?.author?.id || -1,
        tags: detail?.tags || [],
        score: detail?.score || 0,
        like: detail?.counts?.like ?? cards[curId]?.like_count ?? 0,
        comment: detail?.counts?.comment ?? cards[curId]?.comment_count ?? 0,
        collect: detail?.counts?.collect ?? cards[curId]?.collect_count ?? 0,
        episodes: detail?.episodes || [],
      };

  const posterUrl = cover(meta.cover, 900);
  const hasVideo = kind === "video" || !!post?.video_url;
  const articleHtml = kind === "post" && !hasVideo ? (post?.content || "") : "";

  /* 分享：复制播放链接 */
  const shareLink = () => {
    const u = kind === "post" ? (posts[curId]?.video_url || meta.title) : `https://huangguoai.com/video/${curId}/`;
    copyText(u).then(() => toast("链接已复制", "ok")).catch(() => toast("复制失败", "info"));
  };

  /* 倍速：长按 / 锁定 → 2.0x，否则用基准倍速 */
  const effRate = holdRate ?? lockedRate ?? rate;
  /* 进度条显示百分比（拖动时用拖动值） */
  const barProgress = barPct ?? (duration ? time / duration : 0);
  /* 沉浸全屏 + 横屏视频 → 舞台旋转 90°，看起来就是横屏 */
  const rotated = !isDesktop && fs && vsize.w > vsize.h && vsize.h > 0 && !vpLandscape;
  const landscapeVideo = vsize.w > 0 && vsize.h > 0 && vsize.w > vsize.h;
  /* 竖屏快捷胶囊的显隐：不卸载、只改 opacity，这样淡入淡出都能过渡（#19） */
  const capsuleOn = !fs && !clean && !isDesktop && (landscapeVideo || zoom.s > 1.05);
  const isLandscapeCurrent = useCallback(() => {
    if (vsize.w > 0 && vsize.h > 0) return vsize.w > vsize.h;
    const v = videoRef.current?.el();
    if (v && v.videoWidth > 0 && v.videoHeight > 0) {
      return v.videoWidth > v.videoHeight;
    }
    return false;
  }, [vsize.w, vsize.h]);

  /* ── 上下划切集 ──────────────────────────────────────────
   * 「上下划切集」开启时，播放区 overlay 的 touch-action 是 none，
   * 原生滚动不参与：上/下划手势在抬手时一次性判定——
   * 有上一/下一集就切集；没有就切上一/下一部剧。
   * 关闭时保持原生滚动，停稳 150ms 后按所在屏切剧。
   */
  const idxRef = useRef(startIndex);
  const swipeTimer = useRef(0);
  /* 进出全屏 / 旋转 / 窗口缩放后 500ms 内，滚动推算出的位置不算「切剧」（横屏不换视频） */
  const transitionUntil = useRef(0);

  const resolveSwipe = useCallback((target: number) => {
    const prev = idxRef.current;
    if (target === prev) return;
    idxRef.current = target;
    setIndex(target);
  }, []);

  /* 滚动定位 */
  const onScroll = useCallback(() => {
    if (fs || pinchRef.current) return;
    const el = boxRef.current;
    if (!el) return;
    const h = el.clientHeight || 1;
    const i = Math.max(0, Math.min(videoIds.length - 1, Math.round(el.scrollTop / h)));
    if (Date.now() < transitionUntil.current) return;
    if (onNearEnd && i >= videoIds.length - 3) onNearEnd();
    window.clearTimeout(swipeTimer.current);
    swipeTimer.current = window.setTimeout(() => resolveSwipe(i), 150);
  }, [videoIds.length, onNearEnd, resolveSwipe, fs]);

  const go = useCallback((delta: number) => {
    const el = boxRef.current;
    if (!el) return;
    const next = Math.max(0, Math.min(videoIds.length - 1, index + delta));
    el.scrollTo({ top: next * el.clientHeight, behavior: "smooth" });
  }, [index, videoIds.length]);

  /* —— 统一上下切换规则 resolveStep：移动上下划、桌面 ↑↓、右侧箭头、滚轮、「下一个」都只走这里 ——
     切集模式：选集未返回 → 留在当前（「选集加载中…」）；有多集 → 按 ep_num 升序找相邻集，到头再切剧；
     只有 0–1 集或详情失败 → 按视频切换。移动端全屏内只切集，永不切到其他视频。 */
  const [detailErr, setDetailErr] = useState<Record<string, boolean>>({});
  const [detailNonce, setDetailNonce] = useState(0);
  const retryDetail = () => { setDetailErr((m) => ({ ...m, [curId]: false })); setDetailNonce((n) => n + 1); };
  const epStatus: "loading" | "error" | "ok" = detail ? "ok" : detailErr[curId] ? "error" : "loading";
  const epNums = useMemo(
    () => [...new Set(episodes.map((e) => Number(e.ep_num)).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b),
    [episodes],
  );
  const adjEp = (dir: 1 | -1) => (dir === 1 ? epNums.find((n) => n > curEp) : [...epNums].reverse().find((n) => n < curEp));
  type Step = { kind: "ep"; ep: number } | { kind: "video"; index: number } | { kind: "wait" } | { kind: "edge"; msg: string };
  const resolveStep = (dir: 1 | -1): Step => {
    const loaded = !!detail;
    const failed = !loaded && !!detailErr[curId];
    if (!isDesktop && fs) {
      if (kind !== "video") return { kind: "edge", msg: "" };
      if (!loaded && !failed) return { kind: "wait" };
      if (epNums.length <= 1) return { kind: "edge", msg: "" };
      const ep = adjEp(dir);
      return ep !== undefined ? { kind: "ep", ep } : { kind: "edge", msg: dir === 1 ? "已是最后一集" : "已是第一集" };
    }
    if (swipeEp && kind === "video") {
      if (!loaded && !failed) return { kind: "wait" };
      if (loaded && epNums.length > 1) {
        const ep = adjEp(dir);
        if (ep !== undefined) return { kind: "ep", ep };
      }
    }
    const next = index + dir;
    if (next < 0 || next >= videoIds.length) return { kind: "edge", msg: "" };
    return { kind: "video", index: next };
  };
  const detailFailToast = useRef(new Set<string>());
  const stepDir = (dir: 1 | -1, fromGesture = false): boolean => {
    const st = resolveStep(dir);
    if (st.kind === "wait") { toast("选集加载中…", "info"); return false; }
    if (st.kind === "edge") { if (st.msg) toast(st.msg, "info"); return false; }
    if (st.kind === "ep") {
      setEpMap((m) => ({ ...m, [curId]: st.ep }));
      setPanel(null);
      if (fromGesture) {
        toast(`第 ${st.ep} 集${epNums.length ? ` / ${epNums.length}` : ""}`, "info");
        buzz(12);
      }
      return true;
    }
    if (swipeEp && kind === "video" && detailErr[curId] && !details[curId] && !detailFailToast.current.has(curId)) {
      detailFailToast.current.add(curId);
      toast("选集获取失败，已按视频切换", "info");
    }
    go(dir);
    return true;
  };

  const canStep = (dir: 1 | -1) => {
    const st = resolveStep(dir);
    return st.kind === "ep" || st.kind === "video";
  };

  /* —— 切集状态展示（只读）：与 resolveStep 同一规则，只用于告诉用户「这一划会去哪」 —— */
  const epTotal = epNums.length;
  const multiEp = kind === "video" && epTotal > 1;
  const epSwipeOn = swipeEp && kind === "video";
  const stepTarget = (dir: 1 | -1): { label: string; ep: boolean } | null => {
    const st = resolveStep(dir);
    if (st.kind === "ep") return { label: `第 ${st.ep} 集`, ep: true };
    if (st.kind === "video") return { label: dir === 1 ? "下一部" : "上一部", ep: false };
    if (st.kind === "wait") return { label: "选集加载中…", ep: false };
    return null;
  };
  const toggleSwipe = () => { setSwipeEp(!swipeEp); toast(swipeEp ? "上下划切集已关闭" : "上下划切集已开启"); };

  /* 初始定位 */
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      el.scrollTop = startIndex * (el.clientHeight || 1);
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 拉详情（当前 + 邻接预取） */
  useEffect(() => {
    let alive = true;
    const need = [videoIds[index], videoIds[index + 1], videoIds[index - 1]].filter(Boolean);
    need.forEach((id) => {
      if (details[id]) return;
      api.video(id)
        .then((d) => { if (alive) { setDetails((m) => ({ ...m, [id]: d })); setDetailErr((m) => (m[id] ? { ...m, [id]: false } : m)); } })
        .catch(() => { if (alive) setDetailErr((m) => ({ ...m, [id]: true })); });
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, videoIds, detailNonce]);

  /* 吃瓜帖子：直接拿帖子详情（含 video_url） */
  useEffect(() => {
    if (kind !== "post") return;
    let alive = true;
    [videoIds[index], videoIds[index + 1], videoIds[index - 1]].filter(Boolean).forEach((id) => {
      if (posts[id]) return;
      api.post(Number(id)).then((p) => { if (alive) setPosts((m) => ({ ...m, [id]: p })); }).catch(() => {});
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, index, videoIds]);

  /* 相关推荐：切到当前视频时拉一次 */
  useEffect(() => {
    if (!curId || kind !== "video") return;
    let alive = true;
    setRelated([]);
    api.related(curId).then((r) => { if (alive) setRelated(r?.items || []); }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curId, kind]);

  /* 拉播放地址 */
  useEffect(() => {
    if (!curId) return;
    if (playUrls[playKey]) return;
    let alive = true;
    api.play(curId, curEp)
      .then((info) => {
        if (!alive) return;
        const streamUrl = info?.streams?.main || info?.video_url;
        const hevcStream = info?.streams?.hevc || info?.video_url_hevc || "";
        // 接口本身成功但业务失败（status=0 / streams 为空）时不会进 call() 的 catch，
        // 这里把原始 status/msg 落进 debug.log ——「暂无播放地址」的唯一现场证据。
        // src 才是真正喂给播放器的值；video_url 是新接口不再返回的旧字段，别拿它判断成败。
        const raw = info as unknown as Record<string, unknown>;
        const streams = (raw.streams ?? {}) as Record<string, unknown>;
        const kind = streams.main ? "main" : info?.video_url ? "video_url" : streams.hevc ? "hevc" : "-";
        let host = "?";
        try { host = new URL(streamUrl || "").host || "?"; } catch { /* 空地址或非 URL */ }
        logLine(
          `[play] id=${curId} ep=${curEp} src=${streamUrl ? "y" : "n"} kind=${kind} host=${host}` +
          (streamUrl ? "" : ` status=${String(raw.status ?? "?")} msg=${String(raw.msg ?? "")}`),
        );
        // 「暂无播放地址」的现场：接口成功但没给地址时，status/msg 是唯一证据。
        tracePlayback("play.resolve", {
          video_id: curId, episode: curEp, resolved: !!streamUrl, kind, host,
          status: raw.status ?? null, msg: String(raw.msg ?? "") || null,
        });
        if (!streamUrl) throw new Error("暂无播放地址");
        setPlayUrls((m) => ({ ...m, [playKey]: streamUrl }));
        if (hevcStream) setHevcUrls((m) => ({ ...m, [playKey]: hevcStream }));
        addHistory(curId, curEp);
      })
      .catch((e) => { if (alive) { setPlayErr((e as Error).message || "取播放地址失败"); setWaiting(false); } });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curId, curEp, retryNonce]);

  /* 剧集预热：相邻集提前取好播放地址，切集秒开 */
  useEffect(() => {
    if (!curId || kind !== "video") return;
    const ep = epMap[curId] || 1;
    const total = episodes.length;
    const want: number[] = [];
    if (ep > 1) want.push(ep - 1);
    if (total === 0 || ep < total) want.push(ep + 1);
    for (const e of want) {
      const k = `${curId}:${e}`;
      if (playUrls[k]) continue;
      api.play(curId, e)
        .then((info) => {
          const u = info?.streams?.main || info?.video_url;
          const h = info?.streams?.hevc || info?.video_url_hevc || "";
          if (u) setPlayUrls((m) => ({ ...m, [k]: u }));
          if (h) setHevcUrls((m) => ({ ...m, [k]: h }));
        })
        .catch(() => { /* 预热失败不影响当前播放 */ });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curId, curEp, episodes.length]);

  /* 切换条目/集数时重置播放状态 */
  useEffect(() => {
    setTime(0); setDuration(0); setBuffered(0); setErr(""); setPlayErr(""); setWaiting(true); setPaused(false); setDescOpen(false);
    setVsize({ w: 0, h: 0 });
    setPortraitFit("contain");
  }, [playKey]);

  /* 音量/静音同步 */
  useEffect(() => { videoRef.current?.mute(muted); }, [muted]);
  useEffect(() => { videoRef.current?.volume(volume); }, [volume]);
  /* 倍速同步（长按 2x / 锁定 2x / 基准倍速） */
  useEffect(() => { videoRef.current?.rate(effRate); }, [effRate, playKey]);

  /* 离开播放页时把最后位置落盘 */
  useEffect(() => () => {
    const s = liveRef.current;
    if (s.id && s.dur) addHistory(s.id, s.ep, s.t, s.dur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 键盘 */
  useEffect(() => {
    if (!active || controlsLocked) return;
    const fn = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      wake();
      if (panel) { if (e.key === "Escape") setPanel(null); return; }
      switch (e.key) {
        case "ArrowDown": e.preventDefault(); stepDir(1); break;
        case "ArrowUp": e.preventDefault(); stepDir(-1); break;
        case " ": e.preventDefault(); videoRef.current?.toggle(); break;
        case "ArrowLeft": e.preventDefault(); videoRef.current?.seek(Math.max(0, time - 5), "keyboard_shortcut"); break;
        case "ArrowRight": e.preventDefault(); videoRef.current?.seek(time + 5, "keyboard_shortcut"); break;
        case "f": case "F": toggleFull(); break;
        case "t": case "T": setTheater((v) => !v); break;
        case "m": case "M": setMuted((v) => !v); break;
        case "l": case "L": onLike(); break;
        case "s": case "S": onFav(); break;
        case "c": case "C": setPanel("comments"); break;
        case "e": case "E": setPanel("episodes"); break;
        default: break;
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, controlsLocked, panel, time, index, stepDir]);

  /* 安卓返回键：面板打开时先关面板 */
  useEffect(() => {
    if (!panel) return undefined;
    return pushBack(() => { setPanel(null); return true; });
  }, [panel]);

  useEffect(() => {
    const onFs = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const toggleFull = () => {
    const el = boxRef.current?.parentElement;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen().catch(() => {});
  };

  /* —— 播放画面手势 ——
     坐标统一换算为「播放器坐标」：CSS 旋转横屏时 x 沿屏幕纵向、y 沿屏幕横向，
     这样左右区域、调速方向、上滑锁定方向都与画面方向一致。
     优先级：双指缩放 > 横拖定位 > 上下划 > 长按倍速 > 轻点（单击 / 双击）。 */
  const localPoint = (el: HTMLElement, clientX: number, clientY: number) => {
    const r = el.getBoundingClientRect();
    if (rotated) return { x: clientY - r.top, y: r.right - clientX, w: r.height || 1, h: r.width || 1 };
    return { x: clientX - r.left, y: clientY - r.top, w: r.width || 1, h: r.height || 1 };
  };
  const zoneOf = (x: number, w: number) => (x / w < 0.3 ? "left" : x / w > 0.7 ? "right" : "center");

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDesktop || controlsLocked || !active) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      pinchRef.current = {
        d0: d,
        mx0: (pts[0].x + pts[1].x) / 2,
        my0: (pts[0].y + pts[1].y) / 2,
        s0: zoom.s,
        x0: zoom.x,
        y0: zoom.y,
      };
      if (gesture.current?.timer) window.clearTimeout(gesture.current.timer);
      gesture.current = null;
      if (holdRef.current) { holdRef.current = false; setHoldRate(null); }
      lockArmedRef.current = false;
      setLockArmed(false);
      if (lastTapRef.current.timer) { window.clearTimeout(lastTapRef.current.timer); lastTapRef.current.timer = null; }
      setZoom((z) => ({ ...z, g: true }));
      return;
    }
    if (gesture.current || e.button !== 0) return;
    const el = e.currentTarget;
    const p = localPoint(el, e.clientX, e.clientY);
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const playing = videoRef.current?.el()?.paused === false;
    const baseRate = rate;
    const g = {
      x: p.x, y: p.y, t: Date.now(), el, base: time, width: p.w, playing,
      mode: "idle" as "idle" | "hold" | "scrub" | "pan",
      lastX: p.x, lastY: p.y, tier: 1, anchorX: p.x, peakX: p.x, dir: 0, lowY: p.y, lowX: p.x,
      /* 只有正在播放且倍速未锁定时，按住 380ms 才进入长按倍速 */
      timer: playing && lockedRate === null ? window.setTimeout(() => {
        const cur = gesture.current;
        if (!cur || cur.mode !== "idle") return;
        cur.mode = "hold";
        cur.tier = baseRate >= 2 ? 2 : 1;
        cur.anchorX = cur.peakX = cur.lowX = cur.lastX;
        cur.lowY = cur.lastY;
        cur.dir = 0;
        holdRef.current = true;
        setHoldRate(HOLD_RATES[cur.tier]);
        setLockArmed(false);
        lockArmedRef.current = false;
        buzz(25);
      }, 380) as unknown as number : null,
    };
    gesture.current = g;
  };

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    const pz = pinchRef.current;
    if (pz && pointersRef.current.size >= 2) {
      const pts = [...pointersRef.current.values()];
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      const mx = (pts[0].x + pts[1].x) / 2;
      const my = (pts[0].y + pts[1].y) / 2;
      const sc = Math.min(4, Math.max(1, pz.s0 * (d / pz.d0)));
      setZoom({ s: sc, x: pz.x0 + (mx - pz.mx0), y: pz.y0 + (my - pz.my0), g: true });
      return;
    }
    const g = gesture.current;
    if (!g || isDesktop) return;
    const p = localPoint(g.el, e.clientX, e.clientY);
    const dx = p.x - g.x;
    const dy = p.y - g.y;

    if (g.mode === "hold") {
      /* 上滑锁定：从本次长按最低点上移 ≥ 64px 且上移 ≥ 1.2 × 横移 → 待锁定；回落到 < 40px 撤销 */
      if (!lockArmedRef.current && p.y > g.lowY) { g.lowY = p.y; g.lowX = p.x; }
      const up = g.lowY - p.y;
      const side = Math.abs(p.x - g.lowX);
      let armed = lockArmedRef.current;
      if (!armed && up >= 64 && up >= 1.2 * side) armed = true;
      else if (armed && up < 40) armed = false;
      if (armed !== lockArmedRef.current) {
        lockArmedRef.current = armed;
        setLockArmed(armed);
        if (armed) buzz(12);
        else { g.anchorX = g.peakX = p.x; g.dir = 0; g.lowY = p.y; g.lowX = p.x; }
      }
      if (armed) return; // 待锁定期间冻结档位
      /* 左右调速：每 28px 一档；反向超过 6px 从转折点重新计算 */
      if (g.dir !== 0 && (p.x - g.peakX) * g.dir < -6) {
        g.anchorX = g.peakX;
        g.dir = -g.dir;
        g.peakX = p.x;
      } else if (g.dir === 0 || (p.x - g.peakX) * g.dir > 0) {
        g.peakX = p.x;
      }
      const steps = Math.trunc((p.x - g.anchorX) / 28);
      if (steps !== 0) {
        g.dir = Math.sign(steps);
        g.anchorX += steps * 28;
        const next = Math.max(0, Math.min(HOLD_RATES.length - 1, g.tier + steps));
        if (next !== g.tier) {
          g.tier = next;
          setHoldRate(HOLD_RATES[next]);
          buzz(12);
        }
      }
      return;
    }

    if (g.mode === "idle") {
      g.lastX = p.x;
      g.lastY = p.y;
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy)) {
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "scrub";
        videoRef.current?.pause();
        wake();
      } else if (Math.abs(dy) > 14) {
        if (g.timer) window.clearTimeout(g.timer);
        g.mode = "pan";
      }
      return;
    }

    if (g.mode === "scrub") {
      const total = duration || 0;
      if (!total) return;
      const target = Math.max(0, Math.min(total, g.base + (dx / g.width) * total));
      scrubTarget.current = target;
      setScrub({ pct: (target / total) * 100, target });
    }
  };

  /* 单击：控件被自动淡化/隐藏时只恢复控件；否则非全屏切换净屏，全屏切换手动隐藏 */
  const singleTap = (atDown: IdlePhase) => {
    if (!isDesktop && fs) {
      if (atDown === "visible") hideNow(); else wake();
      return;
    }
    if (atDown !== "visible" && !clean) { wake(); return; }
    setClean((v) => !v);
    wake();
  };
  /* 双击：中间播放/暂停；左右 ±10 秒（裁剪到 [0, 时长 - 0.4]，不直接触发结束） */
  const doubleTap = (zone: string) => {
    wake();
    buzz(12);
    if (zone === "center") { videoRef.current?.toggle(); return; }
    const v = videoRef.current?.el();
    // 时长未知（0 / NaN / 直播流 Infinity）时不操作、不提示
    const dur = Number.isFinite(duration) && duration > 0 ? duration : (v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0);
    if (!dur) return;
    const cur = v ? v.currentTime : time;
    const side = zone === "left" ? "left" : "right";
    const target = Math.max(0, Math.min(dur - 0.4, cur + (side === "left" ? -10 : 10)));
    // 已在边界（离开头/末尾不到 0.5 秒）：只提示，不 seek
    if (Math.abs(target - cur) < 0.5) { toast(side === "left" ? "已到开头" : "已到末尾", "info"); return; }
    videoRef.current?.seek(target, "double_tap");
    setTime(target);
    setSeekFx((prev) => {
      const now = Date.now();
      const key = (prev?.key ?? 0) + 1;
      return prev && prev.side === side && now - prev.at < 760 ? { side, secs: prev.secs + 10, at: now, key } : { side, secs: 10, at: now, key };
    });
  };
  useEffect(() => {
    if (!seekFx) return undefined;
    const t = window.setTimeout(() => setSeekFx(null), 760);
    return () => window.clearTimeout(t);
  }, [seekFx]);

  const onUp = (cancelled = false, e?: React.PointerEvent<HTMLDivElement>) => {
    if (e) pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2 && pinchRef.current) {
      pinchRef.current = null;
      // 松手后小于 1.05x 就归位，避免残留"歪着"的画面
      setZoom((z) => (z.s < 1.05 ? { s: 1, x: 0, y: 0, g: false } : { s: z.s, x: z.x, y: z.y, g: false }));
    }
    const g = gesture.current;
    gesture.current = null;
    /* 长按状态必须无条件复位：切集 / 组件重建会把手势对象清掉，
       但 holdRef 若留在 true，下面的 touchmove 会一直 preventDefault，
       整个列表就再也滑不动（表现为「播放后不能上滑」）。 */
    if (holdRef.current) { holdRef.current = false; setHoldRate(null); }
    const wasLockArmed = lockArmedRef.current;
    if (lockArmedRef.current) { lockArmedRef.current = false; setLockArmed(false); }
    /* 取消（旋转、切后台、系统手势）清除待定单击；但 pointerup 之后必然跟一次
       lostpointercapture（此时手势已结束、g 为空），那不算取消，不能吞掉单击。 */
    if (cancelled && (g || !e) && lastTapRef.current.timer) { window.clearTimeout(lastTapRef.current.timer); lastTapRef.current.timer = null; }
    if (!g) return;
    if (g.timer) window.clearTimeout(g.timer);

    if (g.mode === "hold") {
      // 待锁定时抬手 → 锁定当前档位；普通长按 / 取消 → 恢复基准倍速
      if (!cancelled && wasLockArmed) {
        const r = HOLD_RATES[g.tier];
        setLockedRate(r);
        toast(`已锁定 ${fmtX(r)}× · 点顶部标签解除`, "info");
      }
      return;
    }
    if (g.mode === "scrub") {
      const target = scrubTarget.current;
      if (!cancelled && target != null) videoRef.current?.seek(target, "mobile_gesture");
      setScrub(null);
      scrubTarget.current = null;
      if (g.playing && active) videoRef.current?.play();
      return;
    }
    /* 上下划：切集开启或移动端全屏时，手势层是 touch-action:none，抬手一次性判定；
       关着时走原生滚动切剧。全屏内只切集（resolveStep 保证）。 */
    if (g.mode === "pan") {
      if (cancelled || !e) return;
      const p = localPoint(g.el, e.clientX, e.clientY);
      const dy = p.y - g.y;
      const dx2 = p.x - g.x;
      if (Math.abs(dy) > 56 && Math.abs(dy) > Math.abs(dx2) && (swipeEp || (!isDesktop && fs))) {
        stepDir(dy < 0 ? 1 : -1, true);
      }
      return;
    }
    if (!cancelled && e && g.mode === "idle" && Date.now() - g.t < 250) {
      const p = localPoint(g.el, e.clientX, e.clientY);
      const zone = zoneOf(p.x, p.w);
      const pend = lastTapRef.current;
      if (pend.timer && pend.zone === zone && Math.hypot(p.x - pend.x, p.y - pend.y) <= 48) {
        window.clearTimeout(pend.timer);
        lastTapRef.current = { ...pend, timer: null };
        doubleTap(zone);
        return;
      }
      if (pend.timer) {
        // 跨区域或相距太远：第一击立即按单击执行，这一击作为新的第一击
        window.clearTimeout(pend.timer);
        pend.timer = null;
        singleTap(pend.phase);
      }
      const atDown = phaseRef.current;
      lastTapRef.current = {
        zone, x: p.x, y: p.y, phase: atDown,
        timer: window.setTimeout(() => {
          lastTapRef.current.timer = null;
          singleTap(atDown);
        }, 230) as unknown as number,
      };
    }
  };

  useEffect(() => {
    if (!active || controlsLocked) onUp(true);
    // Cancel pending gestures when the page is hidden or controls are locked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, controlsLocked]);

  useEffect(() => () => {
    if (gesture.current?.timer) window.clearTimeout(gesture.current.timer);
    gesture.current = null;
    holdRef.current = false;
    lockArmedRef.current = false;
  }, [playKey]);

  /* 进出全屏：iOS 会在这时把播放打断，过渡期多补几次 play() */
  const keepAlive = useCallback(() => {
    for (const t of keepAliveTimers.current) window.clearTimeout(t);
    keepAliveTimers.current = [];
    for (const delay of [50, 150, 300, 500, 800, 1200]) {
      keepAliveTimers.current.push(window.setTimeout(() => {
        const v = videoRef.current?.el();
        if (v && v.paused) videoRef.current?.play();
      }, delay) as unknown as number);
    }
  }, []);

  const enterFs = useCallback((landscape: boolean) => {
    setClean(false);
    setFs(true);
    wake();
    keepAlive();
    if (!isDesktop) {
      try { void invoke("set_orientation", { landscape }); } catch { /* ignore */ }
      if (landscape) {
        try {
          (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.("landscape")?.catch(() => {});
        } catch { /* ignore */ }
      }
    }
  }, [isDesktop, keepAlive, setClean, setFs, wake]);

  const exitFs = useCallback(() => {
    setClean(false);
    setFs(false);
    wake();
    keepAlive();
    if (!isDesktop) {
      try { void invoke("set_orientation", { landscape: false }); } catch { /* ignore */ }
      try { screen.orientation?.unlock?.(); } catch { /* ignore */ }
    }
  }, [isDesktop, keepAlive, setClean, setFs, wake]);

  /* 安卓系统返回：控件锁定时只提示不退出；沉浸全屏时先退出全屏（当前视频不变） */
  useEffect(() => {
    if (!active || isDesktop || (!controlsLocked && !fs)) return undefined;
    return pushBackGuard(() => {
      if (controlsLocked) { toast("播放控制已锁定，点锁图标解锁", "info"); return true; }
      if (fs) { exitFs(); return true; }
      return false;
    });
  }, [active, isDesktop, controlsLocked, fs, exitFs, toast]);

  /* 旋转 / 切后台：统一取消进行中的手势（结束长按且不锁定、放弃定位、清除待定单击） */
  useEffect(() => {
    const cancel = () => onUp(true);
    window.addEventListener("orientationchange", cancel);
    return () => window.removeEventListener("orientationchange", cancel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => {
    if (lastTapRef.current.timer) window.clearTimeout(lastTapRef.current.timer);
  }, []);

  /* 过渡保护：进出全屏、旋转、窗口缩放后 500ms 内不按滚动位置切剧 */
  useEffect(() => { transitionUntil.current = Date.now() + 500; }, [fs, vpLandscape]);
  useEffect(() => {
    const mark = () => { transitionUntil.current = Date.now() + 500; };
    window.addEventListener("resize", mark);
    return () => window.removeEventListener("resize", mark);
  }, []);

  /* 桌面滚轮（仅切集开启时接管）：累计 |deltaY| ≥ 40 计一步，每步冷却 450ms，触控板惯性不连跳 */
  const wheelRef = useRef({ acc: 0, until: 0 });
  const stepRef = useRef(stepDir);
  stepRef.current = stepDir;
  useEffect(() => {
    const el = boxRef.current;
    if (!el || !isDesktop || !swipeEp || !active) return undefined;
    const fn = (e: WheelEvent) => {
      e.preventDefault();
      const w = wheelRef.current;
      const now = Date.now();
      if (now < w.until) { w.acc = 0; return; }
      w.acc += e.deltaY;
      if (Math.abs(w.acc) < 40) return;
      const dir = w.acc > 0 ? 1 : -1;
      w.acc = 0;
      w.until = now + 450;
      stepRef.current(dir);
    };
    el.addEventListener("wheel", fn, { passive: false });
    return () => el.removeEventListener("wheel", fn);
  }, [isDesktop, swipeEp, active]);

  /* 若用户在视频首帧宽高解析出来前已点进全屏，解析出横屏后自动补发横屏方向请求 */
  useEffect(() => {
    if (isDesktop || !fs || !landscapeVideo) return;
    try { void invoke("set_orientation", { landscape: true }); } catch { /* ignore */ }
    try {
      (screen.orientation as unknown as { lock?: (o: string) => Promise<void> })?.lock?.("landscape")?.catch(() => {});
    } catch { /* ignore */ }
  }, [isDesktop, fs, landscapeVideo]);

  /* 系统真旋转了（iOS 原生请求成功后），CSS 就不再转 90°；
     物理横置手机时自动进入全屏，竖回时自动退出全屏（对齐 LNPANDY 版）。 */
  useEffect(() => {
    if (isDesktop) return undefined;
    const onViewportChange = () => {
      const isLand = window.innerWidth > window.innerHeight;
      setVpLandscape((prev) => {
        if (prev !== isLand && active) {
          setFs(isLand);
          keepAlive();
        }
        return isLand;
      });
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("orientationchange", onViewportChange);
    };
  }, [isDesktop, active, setFs, keepAlive]);

  /* 全屏切换或视口旋转后校准滚动容器 scrollTop：
     - 进入全屏时非当前项已隐藏，当前项位于顶部 scrollTop = 0；
     - 退出全屏回到竖屏列表时，立即把 scrollTop 对齐到 index * clientHeight，
       防止错位到其它视频封面（「横屏播放变成别的剧集」的根因）。 */
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return undefined;
    if (fs) {
      el.scrollTop = 0;
      return undefined;
    }
    const syncScroll = () => {
      const box = boxRef.current;
      if (!box || fs) return;
      box.scrollTop = index * (box.clientHeight || 1);
    };
    syncScroll();
    const raf = requestAnimationFrame(syncScroll);
    const t1 = window.setTimeout(syncScroll, 120);
    const t2 = window.setTimeout(syncScroll, 350);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [fs, vpLandscape, index]);

  useEffect(() => () => {
    for (const t of keepAliveTimers.current) window.clearTimeout(t);
    keepAliveTimers.current = [];
  }, []);

  const lockControls = () => { setPanel(null); setControlsLocked(true); };

  /* 长按倍速期间禁止原生滚动，否则上滑会被列表吃掉、锁不住倍速 */
  useEffect(() => {
    if (isDesktop) return undefined;
    const el = boxRef.current;
    if (!el) return undefined;
    const fn = (e: TouchEvent) => { if (holdRef.current && gesture.current?.mode === "hold") e.preventDefault(); };
    el.addEventListener("touchmove", fn, { passive: false });
    return () => el.removeEventListener("touchmove", fn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDesktop, videoIds.length]);

  /* —— 进度条拖动（旋转舞台下按 Y 轴换算） —— */
  const barPctAt = (clientX: number, clientY: number) => {
    const r = barRef.current?.getBoundingClientRect();
    if (!r) return null;
    const span = rotated ? r.height : r.width;
    if (!span) return null;
    const raw = rotated ? (clientY - r.top) / span : (clientX - r.left) / span;
    return Math.max(0, Math.min(1, raw));
  };
  const barSeekTo = (clientX: number, clientY: number) => {
    const pct = barPctAt(clientX, clientY);
    if (pct == null) return null;
    setBarPct(pct);
    return pct;
  };
  const onBarDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    videoRef.current?.trace("seek.input.down", { input: "mobile_bar" });
    barScrub.current = true;
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ }
    barSeekTo(e.clientX, e.clientY);
  };
  const onBarMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!barScrub.current) return;
    e.stopPropagation();
    videoRef.current?.trace("seek.input.move", { input: "mobile_bar" });
    barSeekTo(e.clientX, e.clientY);
  };
  const onBarUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!barScrub.current) return;
    barScrub.current = false;
    e.stopPropagation();
    const pct = barPctAt(e.clientX, e.clientY);
    if (pct != null && duration) {
      const target = pct * duration;
      videoRef.current?.trace("seek.input.up", { input: "mobile_bar", target });
      videoRef.current?.seek(target, "mobile_bar");
      setTime(target);
    }
    setBarPct(null);
  };

  const togglePip = async () => {
    try {
      const v = videoRef.current?.el();
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (v && document.pictureInPictureEnabled) await v.requestPictureInPicture();
      else toast("当前环境不支持画中画", "info");
    } catch { toast("画中画开启失败", "info"); }
  };

  const requireLogin = () => { if (!user) { setLoginOpen(true); return false; } return true; };

  const onLike = () => {
    if (!curId) return;
    const on = toggleLikeLocal(curId);
    setHeartBurst((n) => n + 1);
    toast(on ? "已加入喜欢" : "已取消喜欢", on ? "heart" : "info");
    if (requireLogin()) { if (kind === "post") api.postLike(Number(curId), on).catch(() => {}); else api.like(curId, curEp, on).catch(() => {}); }
  };

  const onFav = () => {
    if (!curId) return;
    const on = toggleFavLocal(curId);
    toast(on ? "已收藏" : "已取消收藏", on ? "star" : "info");
    if (requireLogin()) { if (kind === "post") api.postCollect(Number(curId), on).catch(() => {}); else api.collect(curId, on).catch(() => {}); }
  };

  const onFollow = () => {
    const uid = meta.authorId > 0 ? meta.authorId : undefined;
    if (!uid) return;
    const on = toggleFollowLocal(uid);
    toast(on ? `已关注 ${detail?.author?.name}` : "已取消关注", on ? "ok" : "info");
    if (requireLogin()) api.follow(uid, on).catch(() => {});
  };

  const pickEp = (ep: number) => {
    setEpMap((m) => ({ ...m, [curId]: ep }));
    setPanel(null);
  };

  const likeCount = useMemo(() => {
    const base = meta.like;
    return base + (isLiked(curId) ? 1 : 0);
  }, [meta.like, curId, isLiked]);

  if (!videoIds.length) {
    return <div className="absolute inset-0 bg-black flex items-center justify-center"><div className="w-9 h-9 spinner" /></div>;
  }

  return (
    <div
      className={`hg-player-ui pb-redesign ${rotated ? "fs-landscape" : (!isDesktop && fs ? "fs-immersive" : "absolute inset-0")} overflow-hidden bg-black player-root ${controlsLocked ? "is-locked" : ""} ${isDesktop ? "player-surface" : ""} ${theater ? "is-theater" : ""} ${isDesktop && idle ? "is-idle" : ""} ${isDesktop && phase === "faded" ? "is-faded" : ""}`}
      style={{ "--pb-fade-opacity": String(Math.max(0.1, 1 - idleTransparency / 100)) } as React.CSSProperties}
      onPointerMove={(e) => { if (isDesktop && e.pointerType === "mouse") wake(); }}
      onWheel={() => { if (isDesktop) wake(); }}
      onFocus={() => wake()}
      onPointerDownCapture={(e) => {
        /* 控件上按下算活动；画面上的第一击交给轻点判定（只负责恢复） */
        if (isDesktop || !(e.target as HTMLElement).closest?.("[data-gesture-layer]")) wake();
      }}>
      <div className="absolute inset-0" inert={controlsLocked}>
      {/* 氛围背景 */}
      <div className="absolute inset-0 scale-110 blur-3xl opacity-25 pointer-events-none">
        {posterUrl && <img src={posterUrl} alt="" className="w-full h-full object-cover" />}
      </div>

      <div ref={boxRef} onScroll={onScroll}
        className={`absolute inset-y-0 left-0 no-bar ${fs ? "overflow-hidden" : "overflow-y-scroll snap-y snap-mandatory overscroll-y-contain"}`}
        style={{ right: isDesktop && panel ? 372 : 0, transition: "right .3s cubic-bezier(.2,0,0,1)" }}>
        {videoIds.map((vid, i) => {
          const isActive = i === index;
          return (
            <section key={vid} className={`${fs && !isActive ? "hidden" : "relative w-full h-full"} snap-start snap-always overflow-hidden`}>
              {isActive ? (
                <div className="absolute inset-0" data-gesture-layer="" style={{ touchAction: swipeEp || (!isDesktop && fs) ? "none" : "pan-y" }}
                  onPointerDown={onDown} onPointerMove={onMove} onPointerUp={(e) => onUp(false, e)} onPointerCancel={(e) => onUp(true, e)} onLostPointerCapture={(e) => onUp(true, e)}>
                {playUrl ? (
                <div style={{ position: "absolute", inset: 0, transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.s})`, transformOrigin: "center center", transition: zoom.g ? "none" : "transform .18s ease-out" }}>
                <VideoSurface key={`${playUrl}#${mediaNonce}`} ref={videoRef} src={playUrl} poster={posterUrl} autoPlay active={active} muted={muted}
                  diagnosticContext={{ active, view: mode, kind, video_id: curId, episode: curEp }}
                  volume={volume} rate={effRate}
                  fit={isDesktop ? "contain" : landscapeVideo ? (fs || vpLandscape ? "contain" : portraitFit) : (vpLandscape ? "contain" : "cover")}
                  onClick={() => { if (isDesktop) videoRef.current?.toggle(); }}
                  onTime={onTimeTick}
                  onDuration={onDurationTick}
                  onSize={(w, h) => setVsize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))}
                  onPlaying={() => { setPaused(false); setWaiting(false); }}
                  onPause={() => setPaused(true)}
                  onWaiting={() => setWaiting(true)}
                  onEnded={() => { const next = adjEp(1); if (next !== undefined) pickEp(next); }}
                  onError={(m) => {
                    setErr(m);
                    if (preferHevc && hevcUrl) {
                      setPreferHevc(false);
                      toast("高清播不了，已切回标准", "info");
                    }
                  }} />
                </div>
                ) : (
                  <div className="absolute inset-0 pointer-events-none">
                    <Img src={detail?.cover || cards[vid]?.cover || posts[vid]?.cover || ""} eager />
                    <div className="absolute inset-0" style={{ background: "rgba(0,0,0,.25)" }} />
                  </div>
                )}
                </div>
              ) : (
                <div className="absolute inset-0">
                  <Img src={detail?.cover || cards[vid]?.cover || posts[vid]?.cover || ""} eager={Math.abs(i - index) <= 1} />
                  <div className="absolute inset-0" style={{ background: "rgba(0,0,0,.25)" }} />
                </div>
              )}

              {/* 图文帖：没有视频就给个正文入口 */}
              {isActive && kind === "post" && !!post && !post.video_url && (
                <div className="absolute inset-0 z-10 flex items-center justify-center">
                  <button type="button" onClick={() => setPanel("article")}
                    className="flex items-center gap-2 h-11 px-5 rounded-full text-[13.5px] font-semibold pressable elev-3"
                    style={{ background: "rgba(255,255,255,.94)", color: "#0b0e15" }}>
                    <IFileText size={17} />查看图文详情
                  </button>
                </div>
              )}

              {/* 只剩极薄一层：给白字垫底用，不再往下压成黑边 */}
              <div className="absolute inset-0 pointer-events-none"
                style={{ background: "linear-gradient(0deg, rgba(8,11,15,.3) 0, rgba(11,14,20,.06) 18%, transparent 36%)" }} />

              {/* 顶部 */}
              {!fs && !clean && mode === "context" ? (
                isDesktop ? (
                  <div className="desktop-context-header">
                    <button onClick={onBack} aria-label="返回"><IBack size={17} /></button>
                    <span>{title}</span>
                    <small>{index + 1} / {videoIds.length}</small>
                  </div>
                ) : (
                  <div className="pb-idle-chrome absolute inset-x-0 z-20 flex items-center gap-2 px-2.5" data-idle={phase} style={{ top: "calc(var(--sat, 0px) + 6px)", paddingRight: 160 }}>
                    <button onClick={onBack} aria-label="返回" className="pb-round shrink-0 elev-1"><IBack size={20} /></button>
                    <span className="text-[14.5px] font-semibold hg-ink hg-ov-shadow truncate">{title}</span>
                    <span className="ml-auto px-2 py-0.5 rounded-full hg-chip text-[11px] font-semibold" style={{ color: "rgba(255,255,255,.9)" }}>{index + 1} / {videoIds.length}</span>
                  </div>
                )
              ) : null}

              {/* 竖屏下的快捷操作（#19）：
                  横版视频 → 保持原样，居中横排一条（画面上下有黑边，居中不压主体）；
                  竖版视频 → 只剩「切集」图标，贴右边缘，避免压住画面正中。
                  显隐用 opacity + 轻微位移过渡（不卸载），净屏/全屏时慢慢淡出。 */}
              {!isDesktop && (
                <div
                  className={landscapeVideo
                    ? "absolute z-20 w-max max-w-[calc(100%-24px)] whitespace-nowrap"
                    : "absolute z-20"}
                  aria-hidden={!(isActive && capsuleOn)}
                  style={{
                    left: landscapeVideo ? "50%" : undefined,
                    right: landscapeVideo ? undefined : 8,
                    top: landscapeVideo ? "64%" : "auto",
                    bottom: landscapeVideo ? undefined : `calc(var(--sab, 0px) + ${bottomInset + 460}px)`,
                    transform: landscapeVideo
                      ? `translate(-50%, ${isActive && capsuleOn ? 0 : 10}px)`
                      : `translateY(${isActive && capsuleOn ? 0 : 10}px)`,
                    opacity: isActive && capsuleOn ? 1 : 0,
                    pointerEvents: isActive && capsuleOn ? "auto" : "none",
                    transition: "opacity .38s cubic-bezier(.4,0,.2,1), transform .38s cubic-bezier(.4,0,.2,1)",
                  }}>
                  <div data-idle={phase} className={landscapeVideo
                    ? "pb-idle-chrome inline-flex items-center gap-0.5 h-8 px-1 rounded-full backdrop-blur-xl elev-2 whitespace-nowrap"
                    : "pb-idle-chrome flex flex-col items-stretch gap-1 p-1 rounded-[18px] backdrop-blur-xl elev-2"}
                    style={{ background: "rgba(12,15,22,.58)", boxShadow: "inset 0 0 0 1px rgba(255,255,255,.09)" }}>
                    {landscapeVideo && (
                      <>
                        <button type="button" onClick={() => {
                          if (zoom.s > 1.05) { setZoom({ s: 1, x: 0, y: 0, g: false }); setPortraitFit("contain"); }
                          else setPortraitFit((f) => (f === "contain" ? "cover" : "contain"));
                        }} className="whitespace-nowrap flex items-center justify-center gap-1 h-[26px] px-3 rounded-full text-[11px] font-semibold pressable transition-colors duration-150"
                          style={{ color: "rgba(255,255,255,.9)" }}>
                          {zoom.s > 1.05 ? `还原 ${zoom.s.toFixed(1)}x` : portraitFit === "contain" ? "铺满" : "适应"}
                        </button>
                        <button type="button" onClick={() => enterFs(true)}
                          className="whitespace-nowrap flex items-center justify-center gap-1 h-[26px] px-3 rounded-full text-[11px] font-semibold pressable transition-colors duration-150"
                          style={{ color: "rgba(255,255,255,.9)" }}>
                          <IExpand size={13} /><span>横屏</span>
                        </button>
                      </>
                    )}
                    {!landscapeVideo && zoom.s > 1.05 && (
                      <>
                        <button type="button" onClick={() => setZoom({ s: 1, x: 0, y: 0, g: false })}
                          className="whitespace-nowrap flex items-center justify-center gap-1 h-[26px] px-3 rounded-full text-[11px] font-semibold pressable transition-colors duration-150"
                          style={{ color: "rgba(255,255,255,.9)" }}>
                          还原 {zoom.s.toFixed(1)}x
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
              {/* 右侧操作栏（桌面） */}
              {!fs && !clean && isDesktop && (
              <div className="absolute z-20 flex flex-col items-center desktop-social">
                <div className="desktop-browse-inline">
                  <button onClick={() => stepDir(-1)} disabled={!canStep(-1)} aria-label="上一个" title={`${stepTarget(-1)?.label || "已是最前"} ↑`}>
                    <IChevronUp size={19} strokeWidth={1.8} />
                  </button>
                  <button onClick={() => stepDir(1)} disabled={!canStep(1)} aria-label="下一个" title={`${stepTarget(1)?.label || "已是最后"} ↓`}>
                    <IChevronDown size={19} strokeWidth={1.8} />
                  </button>
                  <small>{String(index + 1).padStart(2, "0")} / {String(videoIds.length).padStart(2, "0")}</small>
                  {multiEp && <small className={`pb-browse-mode ${epSwipeOn ? "is-ep" : ""}`}>{epSwipeOn ? `↑↓ 切集` : `↑↓ 切剧`}</small>}
                </div>

                {kind === "video" && (
                  <>
                    <button onClick={onLike} className="flex flex-col items-center gap-1 pressable" aria-pressed={isLiked(curId)}>
                      <span key={heartBurst} className={heartBurst ? "a-pop" : ""}>
                        {isLiked(curId) ? <IHeartF size={30} className="text-neon" /> : <IHeart size={30} className="text-white tsh" />}
                      </span>
                      <span className="text-[10.5px] text-white/90 tabular-nums">{fmt(likeCount)}</span>
                    </button>

                    {caps.comments && (
                      <button onClick={() => setPanel("comments")} className="flex flex-col items-center gap-1 pressable">
                        <ICommentF size={27} className="text-white tsh" />
                        <span className="text-[10.5px] text-white/90 tabular-nums">{fmt(meta.comment)}</span>
                      </button>
                    )}

                    <button onClick={onFav} className="flex flex-col items-center gap-1 pressable" aria-pressed={isFav(curId)}>
                      {isFav(curId) ? <IStarF size={27} className="hg-gold" /> : <IStar size={27} className="hg-ink hg-ov-shadow" />}
                      <span className="text-[10.5px] text-white/90 tabular-nums">{fmt(meta.collect)}</span>
                    </button>

                    {caps.episodes && (
                      <button onClick={() => setPanel("episodes")} className="flex flex-col items-center gap-1 pressable">
                        <IList size={26} className="text-white tsh" />
                        <span className="text-[10.5px] text-white/90">选集</span>
                      </button>
                    )}
                  </>
                )}

                <button onClick={shareLink} className="flex flex-col items-center gap-1 pressable">
                  <ILink size={25} className="text-white tsh" />
                  <span className="text-[10.5px] text-white/90">分享</span>
                </button>
              </div>
              )}

              {/* 桌面：左下信息 */}
              {!fs && !clean && isDesktop && (
              <div className="desktop-video-meta">
                <div className="flex items-center gap-2">
                  <span className="text-[15px] font-bold text-white tsh truncate">@{meta.author}</span>
                  {caps.episodes && episodes.length > 0 && (
                    <span className="shrink-0 px-1.5 py-px rounded-md text-[10px] font-bold text-white"
                      style={{ background: "rgba(255,255,255,.16)" }}>
                      第 {curEp}/{episodes.length} 集
                    </span>
                  )}
                   {hevcUrl && (
                     <button type="button" aria-pressed={preferHevc}
                       onClick={() => { setPreferHevc(!preferHevc); toast(preferHevc ? "已切回标准画质" : "已切换高清 HEVC", "ok"); }}
                       className={`shrink-0 h-[18px] px-1.5 rounded-md text-[10px] font-bold flex items-center pressable transition-colors ${preferHevc ? "bg-primary text-on-primary" : "text-white border border-white/30"}`}>
                       {preferHevc ? "HD" : "标清"}
                     </button>
                   )}
                   {!!meta.score && (
                  <span className="shrink-0 text-[11px] font-bold hg-gold hg-ov-shadow">{meta.score.toFixed(1)} 分</span>
                  )}
                </div>

                <p className="mt-1 text-[13.5px] leading-snug hg-ink-2 hg-ov-shadow clamp-2">{meta.title}</p>

                {/* 描述（单行，点开展开） */}
                <button onClick={() => setDescOpen((v) => !v)} className="mt-1 text-left w-full pressable group">
                  <p className={`text-[11.5px] leading-relaxed hg-ink-4 ${descOpen ? "" : "clamp-1"}`}>
                    {meta.desc || "暂无简介"}
                  </p>
                  <span className="text-[10.5px] hg-link font-semibold">{descOpen ? "收起" : "展开简介"}</span>
                </button>
              </div>
              )}

              {/* 移动端底部：右侧操作栏 + 标题 / 集数 / 切集状态 / 进度。
                  整块 pointer-events:none，只有按钮和进度条接收事件：
                  在标题、留白处上下划仍落到下方手势层，不劫持切集。
                  颜色写死不跟主题走：浅色主题下这些字必须仍是白色。 */}
              {!fs && !clean && !isDesktop && (() => {
                const up = isActive ? stepTarget(1) : null;
                const down = isActive ? stepTarget(-1) : null;
                const prog = isActive ? barProgress : 0;
                const dragging = isActive && barPct !== null;
                return (
                <div className="pb-stack pb-idle-chrome absolute inset-x-0 z-20 flex flex-col pointer-events-none" data-idle={isActive ? phase : "visible"}
                  style={{ bottom: `calc(var(--sab, 0px) + ${bottomInset}px)` }}>
                  <div className="pb-rail self-end mr-1.5 mb-2">
                    {hevcUrl && (
                      <button type="button" onClick={() => { setPreferHevc(!preferHevc); toast(preferHevc ? "已切回标准画质" : "已切换高清 HEVC", "ok"); }}
                        className="pb-rail-btn" aria-pressed={preferHevc} aria-label="画质切换">
                        <span className={`flex items-center justify-center h-[24px] min-w-[34px] px-1.5 rounded-md text-[11px] font-bold ${preferHevc ? "bg-primary text-on-primary" : "hg-chip hg-ink-2"}`}>{preferHevc ? "HD" : "标清"}</span>
                        <span>{preferHevc ? "高清" : "标清"}</span>
                      </button>
                    )}
                    <button type="button" onClick={onFav} className="pb-rail-btn" aria-pressed={isFav(curId)} aria-label="收藏">
                      {isFav(curId) ? <IStarF size={28} className="hg-gold" /> : <IStar size={28} />}
                      <span>{meta.collect ? fmt(meta.collect) : "收藏"}</span>
                    </button>
                    {caps.comments && (
                      <button type="button" onClick={() => setPanel("comments")} className="pb-rail-btn" aria-label="评论">
                        <ICommentF size={27} />
                        <span>{meta.comment ? fmt(meta.comment) : "评论"}</span>
                      </button>
                    )}
                    <button type="button" onClick={() => enterFs(isLandscapeCurrent())} className="pb-rail-btn" aria-label="全屏">
                      <IExpand size={26} />
                      <span>全屏</span>
                    </button>
                    <button type="button" onClick={shareLink} className="pb-rail-btn" aria-label="分享">
                      <ILink size={26} />
                      <span>分享</span>
                    </button>
                  </div>

                  <div className="pb-info">
                    <p className="pb-info-title clamp-2">{meta.title}</p>
                    <div className="pb-ep-row">
                      <button type="button" className="pb-chip" onClick={() => setPanel(multiEp ? "episodes" : "detail")}
                        aria-label={multiEp ? `选集，当前第 ${curEp} 集，共 ${epTotal} 集` : "详情"}>
                        {multiEp ? (
                          <>
                            <IList size={15} />
                            <span key={isActive ? playKey : vid} className="pb-chip-num pb-ep-pop">第 {curEp} 集</span>
                            <span className="pb-chip-sub pb-chip-num">/ {epTotal}</span>
                          </>
                        ) : <span>详情</span>}
                        <IChevR size={12} />
                      </button>
                      {caps.episodes && episodes.length > 1 && (
                        <button type="button" onClick={toggleSwipe} className="pb-chip pb-swipe"
                          aria-pressed={swipeEp} aria-label="上下划切集开关">
                          <IVertSwap size={15} />
                          <span>上下划切集</span>
                          <span className="pb-swipe-dot" aria-hidden="true" />
                          <span className="pb-chip-sub">{swipeEp ? "开" : "关"}</span>
                        </button>
                      )}
                    </div>
                    {isActive && epSwipeOn && multiEp && (
                      <div className="pb-swipe-hint">
                        <span className={up ? "" : "is-edge"}><IChevronUp size={13} />上划 {up ? <b>{up.label}</b> : "已是最后"}</span>
                        <span className={down ? "" : "is-edge"}><IChevronDown size={13} />下划 {down ? <b>{down.label}</b> : "已是最前"}</span>
                      </div>
                    )}
                    {isActive && moreError && index >= videoIds.length - 1 && (
                      <button type="button" onClick={() => onRetryMore?.()} className="pb-more-retry hg-chip self-center pointer-events-auto">
                        加载更多失败 · 点按重试
                      </button>
                    )}
                    <div className="pb-progress">
                      <span className="pb-time">{fmtTime(isActive ? (dragging ? (barPct ?? 0) * (duration || 0) : time) : 0)}</span>
                      <div ref={isActive ? barRef : undefined} className={`pb-bar ${dragging ? "is-dragging" : ""}`}
                        onPointerDown={isActive ? onBarDown : undefined} onPointerMove={isActive ? onBarMove : undefined}
                        onPointerUp={isActive ? onBarUp : undefined} onPointerCancel={isActive ? onBarUp : undefined}>
                        <div className="pb-bar-track">
                          <div className="pb-bar-fill" style={{ width: `${prog * 100}%`, transition: dragging ? "none" : "width .25s linear" }} />
                        </div>
                        <span className="pb-bar-thumb" style={{ left: `${prog * 100}%`, transition: dragging ? "none" : "left .25s linear" }} />
                        {dragging && <div className="pb-bar-tip">{fmtTime((barPct ?? 0) * (duration || 0))}</div>}
                      </div>
                      <span className="pb-time is-end">{isActive && duration ? fmtTime(duration) : "--:--"}</span>
                    </div>
                  </div>
                </div>
                );
              })()}


              {/* 横拖定位浮层 */}
              {!isDesktop && scrub && (
                <div className="absolute inset-0 z-30 flex flex-col items-center justify-center pointer-events-none" style={{ background: "rgba(0,0,0,.25)" }}>
                  <span className="text-[26px] font-bold hg-ink tabular-nums hg-ov-shadow">{fmtTime(scrub.target)}</span>
                  <span className="text-[11px] hg-ink-4 mt-1 tabular-nums">/ {fmtTime(duration)}</span>
                  <div className="mt-4 w-[62%] h-[3px] rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,.25)" }}>
                    <div className="h-full bg-white" style={{ width: `${scrub.pct}%` }} />
                  </div>
                </div>
              )}

              {/* 暂停 / 缓冲 */}
              {isActive && paused && !err && !playErr && (
                <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
                  <div className="pb-paused">
                    <button type="button" className="pb-paused-disc pointer-events-auto" aria-label="播放"
                      onClick={() => { wake(); videoRef.current?.play(); }}>
                      <IPlayF size={30} className="hg-ink ml-1" />
                    </button>
                    {!isDesktop && <span>已暂停 · 双击中间继续</span>}
                  </div>
                </div>
              )}
              {/* 双击 ±10 秒反馈：只显示，不接收事件 */}
              {isActive && seekFx && (
                <div key={seekFx.key} className={`pb-seek-fx is-${seekFx.side}`} aria-live="polite">
                  <span className="hg-chip">{seekFx.side === "left" ? `« 后退 ${seekFx.secs} 秒` : `前进 ${seekFx.secs} 秒 »`}</span>
                </div>
              )}
              {isActive && waiting && !err && !playErr && !paused && (
                <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none"><div className="w-9 h-9 spinner" /></div>
              )}
              {isActive && (playErr || err) && (
                <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
                  <div className="pb-error-card pointer-events-auto rounded-xl p-5 flex flex-col items-center gap-3 text-[13px] hg-ink-2" style={{ background: "rgba(0,0,0,.7)" }}>
                    <span className="font-semibold">{playErr ? "这一集暂时无法获取" : "视频加载失败"}</span>
                    <span className="text-[10.5px] hg-ink-4 max-w-[240px] text-center break-all">{playErr || err}</span>
                    <div className="flex items-center gap-2">
                      <button type="button" className="pb-chip" onClick={() => {
                        wake();
                        setWaiting(true);
                        if (playErr) { setPlayErr(""); setRetryNonce((n) => n + 1); }
                        else { setErr(""); setMediaNonce((n) => n + 1); }
                      }}>重试</button>
                      {playErr ? (canStep(1) && (
                        <button type="button" className="pb-chip" onClick={() => stepDir(1)}>下一个</button>
                      )) : (preferHevc && hevcUrl && (
                        <button type="button" className="pb-chip" onClick={() => { setPreferHevc(false); setErr(""); }}>切标准画质</button>
                      ))}
                    </div>
                    {playErr && (
                      <button type="button" className="hg-link text-[12px]" onClick={() => store.push({ kind: "sources" })}>切换视频源</button>
                    )}
                  </div>
                </div>
              )}
            </section>
          );
        })}
      </div>

      {/* 桌面控制条 */}
      {isDesktop && (
        <PlayerControls
          paused={paused} time={time} duration={duration} buffered={buffered} rate={rate}
          muted={muted} volume={volume} theater={theater} fullscreen={fullscreen}
          visible={active && !idle}
          seekEnabled={active && !controlsLocked}
          seekKey={playKey}
          nextDisabled={adjEp(1) === undefined && index >= videoIds.length - 1}
          nextTitle={adjEp(1) !== undefined ? "下一集 E" : "下一部 ↓"}
          swipeEp={swipeEp}
          /* 单片视频源（thePorny）没有「集」，切集与选集控件都不给 */
          onToggleSwipe={caps.episodes ? toggleSwipe : undefined}
          episodeLabel={multiEp ? `第 ${curEp} / ${epTotal} 集` : undefined}
          onEpisodes={caps.episodes ? () => setPanel("episodes") : undefined}
          onToggle={() => videoRef.current?.toggle()}
          onSeek={(t, source) => { videoRef.current?.seek(t, source); setTime(t); }}
          onSeekInteraction={(phase, input, target, pointerTarget) => videoRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget })}
          onRate={(r) => { setRate(r); videoRef.current?.rate(r); }}
          onMute={() => setMuted((m) => !m)}
          onVolume={(v) => setVolume(v)}
          onPip={togglePip}
          onLock={lockControls}
          onTheater={() => setTheater((v) => !v)}
          onFullscreen={toggleFull}
          onNext={() => {
            const nx = adjEp(1);
            if (nx !== undefined) pickEp(nx);
            else go(1);
          }}
        />
      )}

      {/* 移动端：倍速状态 / 锁定提示 */}
      {!isDesktop && (holdSpeed || speedLock || rate !== 1) && (holdSpeed || !idle) && (
        <button
          data-idle={holdSpeed ? "visible" : phase}
          onClick={() => {
            if (holdSpeed) return;
            if (speedLock) { setLockedRate(null); toast("已解除倍速锁定", "info"); }
            else if (rate !== 1) setRate(1);
          }}
          aria-label={speedLock ? `倍速 ${fmtX(effRate)}× 已锁定，点按解锁` : `倍速 ${fmtX(effRate)}×`}
          className={`pb-idle-chrome absolute left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 px-3.5 h-8 rounded-full backdrop-blur-md text-[12px] font-bold elev-2 pressable whitespace-nowrap ${speedLock ? "bg-primary text-on-primary" : "hg-chip hg-gold"}`}
          style={{ top: "calc(var(--sat, 0px) + 54px)" }}>
          {holdSpeed ? (
            <>
              <span aria-hidden="true" style={{ opacity: holdRate === HOLD_RATES[0] ? 0.3 : 1 }}>‹</span>
              <span className="tabular-nums">{fmtX(effRate)}×</span>
              <span aria-hidden="true" style={{ opacity: holdRate === HOLD_RATES[HOLD_RATES.length - 1] ? 0.3 : 1 }}>›</span>
              <span className="font-semibold opacity-80">左右调速</span>
            </>
          ) : speedLock ? (
            <><ILockF size={12} />{fmtX(effRate)}× 已锁定 · 点按解锁</>
          ) : (
            <><IBoltF size={13} />{effRate}x 倍速</>
          )}
        </button>
      )}
      {!isDesktop && holdSpeed && (
        <div
          className={`absolute left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-4 h-10 rounded-xl backdrop-blur-md elev-2 whitespace-nowrap ${lockArmed ? "bg-primary text-on-primary" : "hg-chip-strong hg-ink-2"}`}
          style={{ top: "38%" }}>
          <ILockF size={16} />
          <span className="text-[12.5px] font-bold">{lockArmed ? `松手锁定 ${fmtX(effRate)}×` : `上滑到此锁定 ${fmtX(effRate)}×`}</span>
        </div>
      )}

      {/* 移动端全屏模式下的进度条（普通模式的进度条在底部灰块里） */}
      {!isDesktop && fs && !idle && (
        <div
          className="pb-fs-progress pb-idle-chrome absolute inset-x-0 z-30 px-5 pointer-events-none" data-idle={phase}
          style={{
            bottom: rotated ? 68 : "calc(var(--sab, 0px) + 68px)",
            paddingLeft: rotated ? "calc(var(--sat, 0px) + 20px)" : undefined,
            paddingRight: rotated ? "calc(var(--sab, 0px) + 20px)" : undefined,
          }}>
          <div ref={barRef} className={`pb-bar ${barPct !== null ? "is-dragging" : ""}`}
            onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={onBarUp} onPointerCancel={onBarUp}>
            <div className="pb-bar-track">
              <div className="pb-bar-fill" style={{ width: `${barProgress * 100}%`, transition: barPct !== null ? "none" : "width .25s linear" }} />
            </div>
            <span className="pb-bar-thumb" style={{ left: `${barProgress * 100}%`, transition: barPct !== null ? "none" : "left .25s linear" }} />
            {barPct !== null && <div className="pb-bar-tip">{fmtTime(barPct * (duration || 0))}</div>}
          </div>
        </div>
      )}

      {/* 移动端：沉浸全屏（安卓 WebView 不支持 Fullscreen API，改用应用内沉浸层） */}
      {!isDesktop && fs && !idle && (
        <>
          <button onClick={exitFs} aria-label="退出全屏" data-idle={phase}
            className="pb-round pb-idle-chrome absolute z-40 elev-1"
            style={{
              top: rotated ? 12 : "calc(var(--sat, 0px) + 6px)",
              right: rotated ? "calc(var(--sab, 0px) + 12px)" : 12,
            }}>
            <ICompress size={18} />
          </button>
          {/* 全屏左上：剧名 + 当前集（纯展示，不接收事件） */}
          <div className="pb-idle-chrome absolute z-40 flex items-center gap-2 pointer-events-none" data-idle={phase}
            style={{
              top: rotated ? 14 : "calc(var(--sat, 0px) + 10px)",
              left: rotated ? "calc(var(--sat, 0px) + 16px)" : 14,
              maxWidth: "calc(100% - 180px)",
            }}>
            <span className="truncate text-[13px] font-semibold hg-ink-2 hg-ov-shadow-strong">{meta.title}</span>
            {multiEp && (
              <span key={playKey} className="pb-ep-pop shrink-0 px-2 py-1 rounded-full text-[11.5px] font-bold tabular-nums"
                style={{ background: "rgba(14,17,24,.55)", color: epSwipeOn ? "#f3c969" : "#fff" }}>
                第 {curEp}/{epTotal} 集
              </span>
            )}
          </div>
          <div className="pb-idle-chrome absolute inset-x-0 z-40 px-3 pointer-events-none" data-idle={phase}
            style={{
              bottom: rotated ? 10 : "calc(var(--sab, 0px) + 10px)",
              paddingLeft: rotated ? "calc(var(--sat, 0px) + 12px)" : undefined,
              paddingRight: rotated ? "calc(var(--sab, 0px) + 12px)" : undefined,
            }}>
            <div className="pb-fs-bar pointer-events-auto">
              <button onClick={() => videoRef.current?.toggle()} className="pb-fs-play" aria-label={paused ? "播放" : "暂停"}>
                {paused ? <IPlayF size={20} className="ml-0.5" /> : <IPauseF size={19} />}
              </button>
              <span className="pb-fs-time">{fmtTime(time)}<i>/</i>{fmtTime(duration)}</span>
              <span className="flex-1" />
              {episodes.length > 1 && (
                <button type="button" onClick={toggleSwipe} className="pb-chip pb-swipe" aria-pressed={swipeEp} aria-label="上下划切集开关">
                  <IVertSwap size={14} /><span>切集</span><span className="pb-swipe-dot" aria-hidden="true" />
                </button>
              )}
              <button
                onClick={() => {
                  if (speedLock) { setLockedRate(null); toast("已解除倍速锁定", "info"); return; }
                  const seq = [1, 1.25, 1.5, 2];
                  const i = seq.indexOf(rate);
                  setRate(seq[(i + 1) % seq.length]);
                }}
                aria-label={`倍速 ${effRate}x`}
                className={`pb-chip ${effRate !== 1 ? "is-hot" : ""}`}>
                <IBoltF size={12} />{effRate}x
              </button>
              {adjEp(1) !== undefined && (
                <button onClick={() => { const nx = adjEp(1); if (nx !== undefined) pickEp(nx); }} className="pb-chip"
                  aria-label={`下一集 第${adjEp(1)}集`}>
                  <INext size={14} />下集
                </button>
              )}
            </div>
          </div>
        </>
      )}

      {/* 选集 / 评论：桌面停靠在右侧（画面让位），移动端底部弹层 */}
      {isDesktop ? (
        <div className={`desktop-dock-panel ${panel ? "is-open" : ""}`}>
          <div className="desktop-dock-inner">
            {panel === "episodes" ? (
              <EpisodesPanel videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} status={epStatus} onRetry={retryDetail} />
            ) : panel === "comments" ? (
              <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
            ) : null}
          </div>
        </div>
      ) : (
        <>
          {/* 评论：移动端底部弹层（右侧操作栏「评论」入口） */}
          <Sheet open={panel === "comments"} onClose={() => setPanel(null)}>
            <div className="flex flex-col" style={{ height: "72vh" }}>
              <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
            </div>
          </Sheet>

          {/* 吃瓜图文正文 */}
          <Sheet open={panel === "article"} onClose={() => setPanel(null)}>
            <div className="flex flex-col" style={{ height: "78vh" }}>
              <ArticlePanel title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
            </div>
          </Sheet>

          <Sheet open={panel === "detail" || panel === "episodes"} onClose={() => setPanel(null)}>
            <div className="flex flex-col" style={{ height: "72vh" }}>
              {/* 双栏抽屉：详情 / 选集 */}
              <div className="shrink-0 flex items-center gap-2 px-4 pb-2">
                <div className="flex flex-1 bg-s3 rounded-(--r-ctl) p-1">
                  {(caps.episodes
                    ? ([["detail", "详情"], ["episodes", "选集"]] as const)
                    : ([["detail", "详情"]] as const)
                  ).map(([k, l]) => (
                    <button key={k} onClick={() => setPanel(k as "detail" | "episodes")}
                      className={`flex-1 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${panel === k ? "text-on-sec" : "text-mut"}`}
                      style={panel === k ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{l}</button>
                  ))}
                </div>
                <button onClick={() => setPanel(null)} aria-label="关闭"
                  className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-mut pressable">
                  <IClose size={14} />
                </button>
              </div>

              <div className="flex-1 min-h-0">
                {panel === "episodes" ? (
                  <EpisodesPanel bare videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} status={epStatus} onRetry={retryDetail} />
                ) : (
                  <div className="h-full scroll-y px-4 pb-5">
                    {/* 封面 / 标题 / 评分 / 数据 */}
                    <div className="flex gap-3">
                      <div className="relative w-[84px] shrink-0 rounded-(--r-sm) overflow-hidden bg-s3" style={{ aspectRatio: "3 / 4" }}>
                        <Img src={meta.cover} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-[13.5px] font-bold text-on leading-snug clamp-2">{meta.title}</div>
                        <div className="flex items-center gap-2 mt-1.5">
                          {!!meta.score && <span className="text-[12px] font-bold text-amber">{meta.score.toFixed(1)} 分</span>}
                          {episodes.length > 0 && <span className="text-[10.5px] text-mut">共 {episodes.length} 集</span>}
                        </div>
                        <div className="flex gap-3 mt-2 text-[10.5px] text-mut">
                          <span>点赞 {fmt(meta.like)}</span>
                          <span>收藏 {fmt(meta.collect)}</span>
                          <span>评论 {fmt(meta.comment)}</span>
                        </div>
                      </div>
                    </div>

                    {/* 作者 + 关注 */}
                    <div className="mt-4 flex items-center gap-2.5 rounded-(--r-md) bg-s2 p-2.5">
                      <button
                        onClick={() => meta.authorId > 0 && store.push({ kind: "user", id: meta.authorId, name: meta.author })}
                        className="flex items-center gap-2.5 flex-1 min-w-0 text-left pressable"
                        disabled={meta.authorId <= 0}>
                        <Avatar size={34} name={meta.author} hue={220} />
                        <div className="flex-1 min-w-0">
                          <div className="text-[12.5px] font-semibold text-on truncate">{meta.author}</div>
                          <div className="text-[10px] text-mut">作者</div>
                        </div>
                      </button>
                      {meta.authorId > 0 && (
                        <button onClick={onFollow}
                          className={`h-7 px-3 rounded-full text-[11px] font-semibold pressable shrink-0 ${store.follows.includes(meta.authorId) ? "bg-s3 text-mut" : "bg-primary text-on-primary"}`}>
                          {store.follows.includes(meta.authorId) ? "已关注" : "+ 关注"}
                        </button>
                      )}
                    </div>

                    {/* 相关推荐 */}
                    {related.length > 0 && (
                      <div className="mt-4">
                        <div className="text-[11px] font-semibold text-dim mb-2">相关推荐</div>
                        <div className="scroll-x flex gap-2.5 snap-x">
                          {related.slice(0, 12).map((v) => (
                            <RowCard key={v.id} v={v} onOpen={() => store.push({ kind: "feed", videoIds: related.map((x) => x.id), index: related.findIndex((x) => x.id === v.id), title: "相关推荐" })} />
                          ))}
                        </div>
                      </div>
                    )}

                    {/* 简介 */}
                    <div className="mt-4">
                      <div className="text-[11px] font-semibold text-dim mb-1.5">简介</div>
                      <p className="text-[11.5px] leading-relaxed text-mut whitespace-pre-wrap">{meta.desc || "暂无简介"}</p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </Sheet>
        </>
      )}
      </div>
      {/* 首页顶部：视频源下拉（全屏、净屏、锁定时隐藏；随闲置淡化；只占按钮本身，不挡上下划） */}
      {mode === "home" && kind === "video" && !controlsLocked && active && !fs && !clean && !(isDesktop && fullscreen) && (
        <div data-idle={pickerOpen ? "visible" : phase}
          className="pb-idle-chrome absolute z-40 left-3 pointer-events-none"
          style={{ top: isDesktop ? 12 : "calc(var(--sat, 0px) + 6px)" }}>
          <SourcePicker onOpenChange={setPickerOpen} />
        </div>
      )}
      {!isDesktop && !controlsLocked && active && (!fs || !idle) && (
        <div data-idle={phase} className={`pb-idle-chrome absolute z-40 flex items-center gap-2 ${fs ? "" : "right-3"}`}
          style={{
            top: rotated ? 12 : "calc(var(--sat, 0px) + 6px)",
            right: fs ? (rotated ? "calc(var(--sab, 0px) + 60px)" : 60) : undefined,
          }}>
          {!fs && !clean && <button onClick={() => setMuted(m => !m)} aria-label={muted ? "取消静音" : "静音"}
            className="pb-round elev-1">
            {muted ? <IVolMute size={18} /> : <IVol size={18} />}
          </button>}
          <button onClick={lockControls} aria-label="锁定播放控制" title="锁定播放控制" aria-pressed={false}
            className="pb-round elev-1"><ILockF size={17} /></button>
          {!fs && !clean && <button onClick={() => store.setTab("search")} aria-label="搜索"
            className="pb-round elev-1"><ISearch size={18} /></button>}
        </div>
      )}
      {controlsLocked && <PlaybackLock active={active} onUnlock={() => { setControlsLocked(false); wake(); }} />}
    </div>
  );
}
