import React from "react";
import { cover, fmt } from "../api";
import { useCaps, useProtocolValue } from "../protocol";
import type { VideoCard } from "../types";
import { IHeartF, IPlayF } from "../icons";
import { Img } from "./ui";

/* 封面比例按源区分。
 *
 * 黄果 AI 是竖版短剧海报（约 3:4），卡片用 1.32 的竖框。
 * thePorny 与 missav123 是**单片视频**，封面是横向剧照，而且两个站点的原版
 * **不裁切**——直接按图片原始比例排：
 *   missav  `cover-t.jpg` 实测 330×222（1.486），站点的 `img` 是
 *           `object-fit: fill` + `height: auto`，所以图上没有黑边也没有裁切；
 *   thePorny 的 `thumbnails[0]` 是 700×389（1.80）的 WebP，同为横向。
 *
 * 这里用 `auto` 表示「按图片自然比例」，`Img` 会走 `object-contain` 且不固定高度。
 * 固定成 9/16 会裁掉 missav 两侧约 7%、thePorny 两侧约 12%。 */
const CARD_RATIO: Record<string, number | "auto"> = { hg: 1.32, theporny: "auto", missav: "auto" };

/** 当前源用哪种封面比例；`"auto"` 表示按图片自然比例。 */
export function cardRatio(protocol: string) {
  return CARD_RATIO[protocol] ?? CARD_RATIO.hg;
}

/** 只给「固定比例」用的数值版：竖版源与 RowCard 走这里。 */
export function fixedRatio(protocol: string): number {
  const r = cardRatio(protocol);
  return typeof r === "number" ? r : 9 / 16;
}

/* ——— 瀑布流卡片 ——— */
/* 单片源（thePorny / missav123）用**站点自己的排版**：封面 + 封面下方的标题，
   不在图上压字。
 *
 * 之前标题、作者、点赞全都 `absolute inset-x-0 bottom-0` 叠在封面上，而横向
 * 封面只有 16:9 那么高，三行字一压就占了半张图——这就是「文字占了一半」。
 * 两个站点的原版都是图归图、字归字：
 *   missav  卡片 = 16:9 封面（aspect-w-16 aspect-h-9）+ 下方 `my-2 text-sm truncate` 标题；
 *   thePorny 同为「缩略图 + 下方一行标题」。
 * 黄果 AI 是竖版海报 + 角标，仍保留原来的压字样式（那是短剧列表的设计）。 */
export function WaterfallCard({ v, onOpen }: { v: VideoCard; onOpen: () => void }) {
  const caps = useCaps();
  if (!caps.serial) {
    /* 单片源：与站点一致的「图 + 图下标题」。
     *
     * 图**不裁切**（`Img fit="natural"`），比例随图片走；标题 14px / 单行截断
     * （站点实测 `font-size: 14px`、`truncate`）。不画作者与点赞——这两个源这两项
     * 恒为 0，画出来只是噪音，也会把卡片撑高、显得视频更小。 */
    return (
      <button onClick={onOpen} className="w-full text-left pressable block">
        <div className="relative w-full rounded-(--r-sm) overflow-hidden bg-s1 elev-1">
          <Img src={v.cover} fit="natural" />
          {!!v.duration && (
            <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded-md text-[11px] font-semibold text-white/95 bg-black/70 tabular-nums">
              {v.duration}
            </span>
          )}
        </div>
        <div className="mt-1.5 px-0.5 text-[13px] leading-tight text-on clamp-1">{v.title}</div>
      </button>
    );
  }
  return (
    <button onClick={onOpen}
      className="relative w-full overflow-hidden text-left bg-s1 elev-1 pressable block rounded-(--r-sm)"
      style={{ paddingTop: `${fixedRatio(useProtocolValue().protocol) * 100}%` }}>
      <Img src={v.cover} />
      <div className="absolute inset-x-0 bottom-0 h-3/5 bg-gradient-to-t from-black/85 via-black/30 to-transparent" />
      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md text-[9px] font-bold brand-grad elev-1">
        {v.is_finished ? "已完结" : `更新至${v.episode_count}集`}
      </span>
      <span className="absolute top-1.5 right-1.5 flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-black/45 backdrop-blur-sm text-[9px] font-semibold text-white/90">
        <IPlayF size={9} />{fmt(v.hot)}
      </span>
      <div className="absolute inset-x-0 bottom-0 p-2">
        <div className="text-[11.5px] font-medium text-white leading-snug clamp-2 tsh">{v.title}</div>
        <div className="flex items-center justify-between mt-1">
          <span className="text-[9.5px] text-white/65 truncate max-w-[60%]">{v.author?.name || "HGhubX"}</span>
          <span className="flex items-center gap-0.5 text-[9.5px] text-white/75"><IHeartF size={10} className="text-white/70" />{fmt(v.like_count)}</span>
        </div>
      </div>
    </button>
  );
}

/* ——— 近无缝瀑布流 ——— */
/* 改用 CSS Grid 代替 CSS multi-column：
   WebKitGTK 2.52.6 在 columns + column-fill:balance 下会裁剪/丢弃第 2、3 列顶部的首卡，
   Grid 布局绕开该渲染 bug；translateZ(0) 兜底强制合成层，避免再次被裁剪。
   列数按源分：黄果 AI 竖版海报 2 列就够；单片源封面是横向的，2 列会让每张图
   小得看不清，站点自己也是 `grid-cols-2 md:grid-cols-3 xl:grid-cols-4`。 */
export function Masonry({ videos, onOpen, wide = false, gap = "gap-1" }: {
  videos: VideoCard[]; onOpen: (v: VideoCard) => void; wide?: boolean; gap?: string;
}) {
  const caps = useCaps();
  /* 手机一律 2 列（与两个站点的原版一致：`grid-cols-2 md:grid-cols-3 xl:grid-cols-4`）。
     桌面加宽时才多给几列——横向封面比竖版海报矮，同样宽度能塞下更多。 */
  const cols = !caps.serial
    ? (wide ? "grid-cols-4 xl:grid-cols-5" : "grid-cols-2")
    : (wide ? "grid-cols-3 xl:grid-cols-4" : "grid-cols-2");
  return (
    <div className={`grid ${cols} ${gap} items-start`}>
      {videos.map((v) => (
        <div key={v.id} style={{ transform: "translateZ(0)" }}>
          <WaterfallCard v={v} onOpen={() => onOpen(v)} />
        </div>
      ))}
    </div>
  );
}

/* 横向卡片角标：连载「连载 · 更新至 N 集」，完结「完结 · N 集」（N 取 total_episodes || episode_count）。
 * 单片源没有「连载 / 完结」这回事，返回空串，调用方据此不渲染角标。 */
export const rowBadge = (v: Pick<VideoCard, "is_finished" | "total_episodes" | "episode_count">) => {
  const n = v.total_episodes || v.episode_count;
  if (v.is_finished) return n ? `完结 · ${n} 集` : "完结";
  return n ? `连载 · 更新至 ${n} 集` : "连载";
};

/* ——— 分类横向卡片 ——— */
export function RowCard({ v, onOpen }: { v: VideoCard; onOpen: () => void }) {
  const caps = useCaps();
  const ratio = fixedRatio(useProtocolValue().protocol);
  return (
    <button onClick={onOpen} className="w-[104px] shrink-0 text-left snap-start pressable group">
      <div className="relative w-full rounded-(--r-sm) overflow-hidden bg-s1 elev-1" style={{ paddingTop: `${ratio * 100}%` }}>
        <Img src={v.cover} />
        <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/75 to-transparent" />
        {caps.serial && (
          <span className="absolute top-1.5 left-1.5 max-w-[calc(100%-12px)] truncate whitespace-nowrap px-1.5 py-0.5 rounded-md text-[8.5px] font-bold brand-grad">
            {rowBadge(v)}
          </span>
        )}
        {!!v.score && (
          <span className="absolute bottom-1.5 left-1.5 text-[9px] font-bold text-amber tsh">{v.score.toFixed(1)} 分</span>
        )}
        <span className="absolute bottom-1.5 right-1.5 flex items-center gap-0.5 text-[9px] font-semibold text-white/90 tsh"><IPlayF size={9} />{fmt(v.hot)}</span>
      </div>
      <div className="mt-1.5 text-[11.5px] font-medium text-on clamp-1 leading-tight">{v.title}</div>
      <div className="text-[10px] text-mut clamp-1 mt-0.5">{v.tags?.slice(0, 2).join(" · ")}</div>
    </button>
  );
}

/* ——— 排行榜条目 ——— */
export function RankRow({ item, onOpen, metricMax }: {
  item: { rank: number; video_id: string; title: string; cover: string; tags: string[]; score: number; metric_value: number; metric_label: string };
  onOpen: () => void; metricMax: number;
}) {
  const i = item.rank - 1;
  return (
    <button onClick={onOpen}
      className={`w-full flex items-center gap-3 p-2.5 rounded-(--r-md) text-left mb-2 pressable a-rise ${i < 3 ? "bg-s3" : "bg-s2"}`}
      style={{ animationDelay: `${Math.min(i * 35, 300)}ms` }}>
      <span className={`w-7 h-7 rounded-full flex items-center justify-center text-[13px] font-bold shrink-0 tabular-nums ${i === 0 ? "bg-primary text-on-primary" : i < 3 ? "tonal" : "text-dim"}`}>{item.rank}</span>
      <div className="relative w-[52px] h-[68px] rounded-lg overflow-hidden bg-s3 shrink-0">
        <Img src={item.cover} />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[12.5px] font-medium text-on clamp-2 leading-snug">{item.title}</div>
        <div className="flex items-center gap-2 mt-1.5">
          <span className="text-[10px] text-mut truncate">{item.tags?.slice(0, 2).join(" · ")}</span>
          <span className="flex items-center gap-0.5 text-[10px] font-bold text-primary">{fmt(item.metric_value)}</span>
        </div>
        <div className="mt-1.5 h-[3px] rounded-full bg-s4 overflow-hidden">
          <div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(6, Math.round((item.metric_value / Math.max(1, metricMax)) * 100))}%` }} />
        </div>
      </div>
    </button>
  );
}