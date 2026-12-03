/* 站点协议（后端类型）：黄果 AI 与 thePorny 是两套完全不同的后端。
 *
 * 差异见 src-tauri/src/lines.rs 顶部表格。前端只需要知道三件事：
 *   1. 分类清单从哪来（黄果 AI 写死在前端，thePorny 由后端给）；
 *   2. 有没有「集」的概念（thePorny 是单片，恒 1 集）；
 *   3. 有没有吃瓜帖 / 榜单 / 用户 / 评论（thePorny 没有）。
 *
 * 协议跟着当前线路走，切源后要重新读（`lineEpoch` 变了就重取）。 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";

export type Protocol = "hg" | "theporny" | "missav";

export type ProtocolCategory = { id: string; name: string };

export type ProtocolInfo = {
  protocol: Protocol;
  base: string;
  categories: ProtocolCategory[];
  /** 是否已经从后端读到协议。false 时 protocol 只是兜底值，不能据此决定 UI 形态。 */
  ready: boolean;
};

/** 黄果 AI 的分类写死在前端（见 pages/Category.tsx 的 CHANNELS）。 */
export const HG_CATEGORIES: ProtocolCategory[] = [
  { id: "ai-duanju", name: "AI成人短剧" },
  { id: "ai-manju", name: "AI成人漫剧" },
  { id: "original", name: "原创" },
];

/** 协议能力表：UI 据此隐藏对不上的入口，而不是点了才报错。 */
export const CAPS: Record<Protocol, {
  /** 有「集」的概念，播放器要显示选集 */
  episodes: boolean;
  /** 有吃瓜帖 */
  posts: boolean;
  /** 有排行榜 */
  ranks: boolean;
  /** 有专题 / 标签 */
  topics: boolean;
  /** 有用户主页 / 关注 */
  users: boolean;
  /** 有评论 */
  comments: boolean;
  /** 支持登录（thePorny 的登录走站点自己的表单，本项目不接） */
  login: boolean;
  /** 有「连载 / 已完结」这回事。单片源恒 1 集，画这个角标纯属噪音。 */
  serial: boolean;
}> = {
  hg: { episodes: true, posts: true, ranks: true, topics: true, users: true, comments: true, login: true, serial: true },
  theporny: { episodes: false, posts: false, ranks: false, topics: false, users: false, comments: false, login: false, serial: false },
  /* missav123：单片浏览 + 搜索，没有帖子/榜单/专题/用户/评论/登录。
     分类是站点的固定路径（新作上市 / 最近更新 / 中文字幕 / 无码流出），可一直翻页。 */
  missav: { episodes: false, posts: false, ranks: false, topics: false, users: false, comments: false, login: false, serial: false },
};

export const capsOf = (p: Protocol) => CAPS[p] ?? CAPS.hg;

/** 后端返回的协议标识 → 前端的联合类型（未知值一律按黄果 AI 处理）。 */
export const normalizeProtocol = (raw: string | undefined): Protocol =>
  raw === "theporny" ? "theporny" : raw === "missav" ? "missav" : "hg";

/** 拉一次协议信息（不依赖任何 React 上下文，供 AppProvider 与独立页面调用）。 */
export async function fetchProtocol(): Promise<ProtocolInfo> {
  try {
    const r = await api.protocol();
    return {
      protocol: normalizeProtocol(r.protocol),
      base: r.base,
      categories: Array.isArray(r.categories) && r.categories.length ? r.categories : HG_CATEGORIES,
      ready: true,
    };
  } catch {
    // 读不到就按黄果 AI 处理，保持旧行为（ready 仍置真，否则界面会一直等）
    return { protocol: "hg", base: "", categories: HG_CATEGORIES, ready: true };
  }
}

/** 当前线路的协议信息。切源（lineEpoch 变化）后自动重取。
 *
 *  注意：这个 hook 依赖 `useStore()`，只能在 AppProvider **内部**（即已挂载 StoreCtx 的
 *  子树）使用。AppProvider 自己要用 [`fetchProtocol`] + [`ProtocolProvider`]。 */
export function useProtocol(): ProtocolInfo & { ready: boolean } {
  const { lineEpoch } = useStore();
  const [info, setInfo] = useState<ProtocolInfo>({ protocol: "hg", base: "", categories: [], ready: false });
  const alive = useRef(true);
  /* 必须在挂载时把 alive 置回 true：StrictMode（以及任何重挂载）会先跑一次
     cleanup 再重跑 effect，只写 `return () => alive.current = false` 会让它永久为 false，
     于是后续请求的回调全部提前 return——表现就是界面一直停在加载态。 */
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const refresh = useCallback(() => {
    api.protocol()
      .then((r) => {
        if (!alive.current) return;
        setInfo({
          protocol: normalizeProtocol(r.protocol),
          base: r.base,
          categories: Array.isArray(r.categories) && r.categories.length ? r.categories : HG_CATEGORIES,
          ready: true,
        });
      })
      .catch(() => {
        // 读不到就按黄果 AI 处理，保持旧行为
        if (!alive.current) return;
        setInfo({ protocol: "hg", base: "", categories: HG_CATEGORIES, ready: true });
      });
  }, []);

  useEffect(refresh, [refresh, lineEpoch]);
  return info;
}

/** 分类清单：thePorny 用后端给的，黄果 AI 用前端写死的。 */
export function categoriesOf(info: ProtocolInfo): ProtocolCategory[] {
  return info.protocol === "hg" ? HG_CATEGORIES : info.categories;
}

/* ───────────────────────── Context 版本 ─────────────────────────
 * Feed / Player 是每帧都在跑的热路径，**不能**在它们内部各自 useProtocol()：
 * 每个实例都会多一次状态更新，导致播放器在拿到首片后被重建、hls 分片无限重试。
 * 改由 AppProvider 读一次，播放器只订阅 Context（值稳定，不触发额外渲染）。
 */

const ProtocolCtx = createContext<ProtocolInfo>({
  protocol: "hg",
  base: "",
  categories: HG_CATEGORIES,
  ready: false,
});

export const ProtocolProvider = ProtocolCtx.Provider;

/** 只读订阅：拿当前协议与分类，不发起请求。 */
export function useProtocolValue(): ProtocolInfo {
  return useContext(ProtocolCtx);
}

/** 只读订阅能力表，播放器里用这个。 */
export function useCaps() {
  return capsOf(useContext(ProtocolCtx).protocol);
}

/* ───────────────────────── thePorny 的「排序 / 内容池」 ─────────────────────────
 *
 * 三个地方各有各的语义，别混：
 *
 * 1. **首页**：站点有 5 个固定内容池（a1 模板 `listHomeVideos()` 的 `type`），
 *    标签来自 `updateTitleNames()`。这些是**首页的分区**，不是分类页的排序：
 *
 *      home_recent → 最新上传      home_hot   → 当前热播
 *      home_vip    → VIP专区       home_japan → 日本高清
 *      home_high   → 站长推荐
 *
 * 2. **搜索页**：`/search` 的「最新 / 最热」是真正的排序，映射成
 *    `sortBy=time|views`，还能按 `filterCategory`（all/91/taiwan/japan/eu）过滤。
 *
 * 3. **分类页**：站点 `/videos?type=<T>` **没有任何排序控件**。
 *    实测 DOM 里「最新/最热/排序/热门」出现次数都是 0，带 sort/sortBy/order
 *    参数也照样只发 `/sevenVideos?page=&type=`。所以分类页不给排序。
 */
export type TpPool = { type: string; label: string };

/** 首页的 5 个内容池（顺序与站点 `updateTitleNames()` 一致）。 */
export const TP_POOLS: TpPool[] = [
  { type: "home_recent", label: "最新上传" },
  { type: "home_hot", label: "当前热播" },
  { type: "home_vip", label: "VIP专区" },
  { type: "home_japan", label: "日本高清" },
  { type: "home_high", label: "站长推荐" },
];

/** 搜索页的真实排序项（`sort` → `sortBy`）。 */
export const TP_SORTS = [
  { value: "time", label: "最新" },
  { value: "views", label: "最热" },
] as const;

/** 站点搜索页的分类过滤器（`filterCategory` 的 option 值，只有这 5 个）。 */
export const TP_SEARCH_CATES = [
  { value: "all", label: "全部分类" },
  { value: "91", label: "国产91" },
  { value: "taiwan", label: "台湾传媒" },
  { value: "japan", label: "日本" },
  { value: "eu", label: "欧美" },
] as const;
