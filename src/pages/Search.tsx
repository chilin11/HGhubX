import { useEffect, useRef, useState } from "react";
import { api, fmt, isMobile } from "../api";
import type { HotWord, Post, RankItem, VideoCard } from "../types";
import { useStore } from "../store";
import { Masonry, RankRow } from "../components/cards";
import { Empty, Img } from "../components/ui";
import { IBack, IClose, IFireF, IRefresh, ISearch, ITrophy } from "../icons";
import { TP_SEARCH_CATES, TP_SORTS, useProtocolValue } from "../protocol";

const HOT_TAGS = ["都市", "逆袭", "古风", "系统", "后宫", "校园", "仙侠", "职场", "大男主", "御姐", "脑洞", "奇幻"];

export default function Search({ active, wide }: { active: boolean; wide: boolean }) {
  const { push, searchHist, addSearch, clearSearchHist, toast } = useStore();
  /* thePorny 的搜索页支持「最新/最热」排序 + 分类过滤（站点唯一支持排序的地方）；
     黄果 AI 的搜索接口没有这两个维度，不显示。 */
  const isTp = useProtocolValue().protocol === "theporny";
  const [sort, setSort] = useState<string>("time");
  const [cate, setCate] = useState<string>("all");
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [tab, setTab] = useState<"video" | "post">("video");
  const showFilters = isTp && tab === "video";
  const [items, setItems] = useState<VideoCard[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  /* 请求序号：新关键词或清空时自增，过期请求的结果直接丢弃 */
  const seqRef = useRef(0);
  const [hotWords, setHotWords] = useState<HotWord[]>([]);

  /* 移动端进入搜索页不自动聚焦：iOS 会立刻弹键盘遮住内容（#20）。
     桌面端没有软键盘，聚焦便于直接打字。 */
  useEffect(() => {
    if (active && !isMobile) inputRef.current?.focus();
  }, [active]);

  const refreshHot = () => {
    api.searchHot().then((r) => setHotWords(r?.items || [])).catch(() => {});
  };
  useEffect(() => {
    if (active) refreshHot();
  }, [active]);

  const run = async (keyword: string, p: number, kind: "video" | "post" = tab, sortOverride: string = sort, cateOverride: string = cate) => {
    if (p > 1 && (busy.current || p > pages)) return;
    const seq = p === 1 ? ++seqRef.current : seqRef.current;
    busy.current = true;
    setLoading(true);
    try {
      const res = showFilters
        ? await api.search(keyword, p, 20, kind, sortOverride, cateOverride)
        : await api.search(keyword, p, 20, kind);
      if (seq !== seqRef.current) return;
      if (kind === "post") {
        const list = (res?.items || []) as unknown as Post[];
        setPosts((prev) => {
          const base = p === 1 ? [] : prev;
          const seen = new Set(base.map((x) => x.id));
          return [...base, ...list.filter((x) => !seen.has(x.id))];
        });
      } else {
        const list = (res?.items || []) as unknown as VideoCard[];
        setItems((prev) => {
          const base = p === 1 ? [] : prev;
          const seen = new Set(base.map((x) => x.id));
          return [...base, ...list.filter((x) => !seen.has(x.id))];
        });
      }
      setPage(p);
      setPages(res?.pagination?.pages || 1);
      setErr(null);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setErr((e as Error).message || "搜索失败");
    } finally {
      if (seq === seqRef.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  };

  const changeTab = (next: "video" | "post") => {
    if (next === tab) return;
    setTab(next);
    setItems([]);
    setPosts([]);
    setPage(0);
    setPages(1);
    setErr(null);
    if (submitted) void run(submitted, 1, next);
  };

  const submit = (keyword: string) => {
    const k = keyword.trim();
    // thePorny 允许不带关键词浏览（站点用 keywords:"1" 表示全部）
    if (!k && !showFilters) return;
    setSubmitted(k || "全部");
    addSearch(k);
    setItems([]);
    setPosts([]);
    setPage(0);
    setPages(1);
    run(k, 1);
  };

  /* 切排序 / 切分类：必须把新值直接传进 run（state 是异步的） */
  const pickSort = (value: string) => {
    if (value === sort) return;
    setSort(value);
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void run(submitted === "全部" ? "" : submitted, 1, "video", value, cate);
  };

  const pickCate = (value: string) => {
    if (value === cate) return;
    setCate(value);
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void run(submitted === "全部" ? "" : submitted, 1, "video", sort, value);
  };

  const querying = submitted.length > 0;

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      {/* 搜索栏 */}
      <div className="shrink-0 px-4 pb-3 flex items-center gap-2.5" style={{ paddingTop: "calc(var(--sat, 0px) + 12px)" }}>
        <form className="flex-1 flex items-center gap-2 h-11 rounded-(--r-ctl) bg-s3 px-3.5 focus-within:bg-s4 transition-colors"
          onSubmit={(e) => { e.preventDefault(); submit(q); }}>
          <ISearch size={17} className="text-mut shrink-0" />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索短剧、帖子、题材…"
            className="flex-1 min-w-0 bg-transparent text-[13.5px] text-on placeholder-dim outline-none" />
          {q && <button type="button" onClick={() => { seqRef.current++; busy.current = false; setLoading(false); setQ(""); setSubmitted(""); setItems([]); setPosts([]); }} className="w-5 h-5 rounded-full bg-s4 flex items-center justify-center text-mut pressable"><IClose size={11} /></button>}
        </form>
        <button onClick={() => push({ kind: "ranks" })} aria-label="排行榜"
          className="w-11 h-11 rounded-(--r-sm) flex items-center justify-center bg-primary text-on-primary pressable elev-2">
          <ITrophy size={19} />
        </button>
      </div>

      {/* thePorny：站点搜索页的「最新 / 最热」+ 分类过滤（唯一支持排序的地方） */}
      {showFilters && (
        <div className="shrink-0 px-4 pb-2.5 flex flex-col gap-2">
          <div className="flex gap-2 scroll-x">
            {TP_SORTS.map((s) => (
              <button key={s.value} onClick={() => pickSort(s.value)}
                className={`shrink-0 px-4 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${sort === s.value ? "tonal text-on-sec" : "bg-s3 text-mut"}`}
                style={sort === s.value ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{s.label}</button>
            ))}
          </div>
          <div className="flex gap-2 scroll-x">
            {TP_SEARCH_CATES.map((c) => (
              <button key={c.value} onClick={() => pickCate(c.value)}
                className={`shrink-0 px-3.5 h-7 rounded-full text-[11.5px] font-semibold pressable ${cate === c.value ? "tonal text-on-sec" : "bg-s3 text-mut"}`}
                style={cate === c.value ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{c.label}</button>
            ))}
          </div>
        </div>
      )}

      <div className="flex-1 scroll-y px-4 pb-24">
        {!querying ? (
          <>
            {hotWords.length > 0 && (
              <div className="mt-1 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-[13px] font-semibold text-on/90"><IFireF size={15} className="text-primary" />热搜榜</span>
                  <button onClick={refreshHot} className="flex items-center gap-1 text-[11px] text-mut pressable"><IRefresh size={12} />刷新</button>
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-2 mt-3">
                  {hotWords.slice(0, 10).map((h, i) => (
                    <button key={h.word} onClick={() => { setQ(h.word); submit(h.word); }}
                      className="flex items-center gap-2 min-w-0 text-left pressable">
                      <span className={`w-4.5 h-4.5 shrink-0 rounded-(--r-xs) flex items-center justify-center text-[10.5px] font-bold ${i < 3 ? "bg-primary text-on-primary" : "bg-s3 text-dim"}`}>{i + 1}</span>
                      <span className="truncate text-[12px] text-on/85 flex-1">{h.word}</span>
                      <span className="text-[10px] text-dim shrink-0">{fmt(h.heat)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {searchHist.length > 0 && (
              <div className="mt-1 a-rise">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-bold text-on">搜索历史</span>
                  <button onClick={clearSearchHist} className="text-[11px] text-dim pressable">清空</button>
                </div>
                <div className="flex flex-wrap gap-2 mt-2.5">
                  {searchHist.map((h) => (
                    <button key={h} onClick={() => { setQ(h); submit(h); }} className="px-3.5 h-8 rounded-(--r-ctl) bg-s3 text-[12px] text-on/80 pressable">{h}</button>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-5 rounded-(--r-md) bg-s2 p-3.5 a-rise">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-[13px] font-semibold text-on/90"><IFireF size={15} className="text-primary" />热门题材</span>
                <button onClick={() => push({ kind: "ranks" })} className="text-[11px] text-primary font-semibold pressable">完整榜单 ›</button>
              </div>
              <div className="flex flex-wrap gap-2 mt-3">
                {HOT_TAGS.map((t) => (
                  <button key={t} onClick={() => { setQ(t); submit(t); }}
                    className="px-3 h-7 rounded-(--r-ctl) bg-s3 text-[12px] text-on/85 pressable">{t}</button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between mt-6 mb-2.5">
              <span className="text-[13px] font-bold text-on">为你推荐</span>
              <button onClick={() => submit(HOT_TAGS[Math.floor(Math.random() * HOT_TAGS.length)])}
                className="flex items-center gap-1 text-[11.5px] text-mut pressable"><IRefresh size={13} />换一批</button>
            </div>
            <p className="text-[11.5px] text-dim leading-relaxed">
              输入关键词后按回车搜索，也可以点上面的题材直接看片单。
            </p>
          </>
        ) : (
          <>
            <div className="flex gap-1 p-1 rounded-(--r-ctl) bg-s3 mt-1 mb-3">
              {([["video", "视频"], ["post", "帖子"]] as const).map(([k, label]) => (
                <button key={k} onClick={() => changeTab(k)}
                  className={`flex-1 h-8 rounded-(--r-sm) text-[12px] font-semibold pressable ${tab === k ? "tonal text-on-sec" : "text-mut"}`}
                  style={tab === k ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{label}</button>
              ))}
            </div>
            <div className="text-[11.5px] text-mut mb-2.5">「{submitted}」共 <span className="text-primary font-bold">{tab === "video" ? items.length : posts.length}</span> 条结果</div>
            {(tab === "video" ? items.length : posts.length) ? (
              <>
                {tab === "video" ? (
                  <Masonry videos={items} wide={wide} onOpen={(v) => push({ kind: "feed", videoIds: items.map((x) => x.id), index: items.findIndex((x) => x.id === v.id), title: `搜索 · ${submitted}` })} />
                ) : (
                  <div className={`${wide ? "columns-3 xl:columns-4" : "columns-2"} gap-2`}>
                    {posts.map((post) => (
                      <button key={post.id} onClick={() => push({ kind: "post", id: post.id })}
                        className="w-full break-inside-avoid mb-2 relative rounded-(--r-sm) overflow-hidden bg-s1 elev-1 pressable block"
                        style={{ paddingTop: "128%" }}>
                        <Img src={post.cover} />
                        <div className="absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-black/90 via-black/40 to-transparent" />
                        <div className="absolute inset-x-0 bottom-0 p-2">
                          <div className="text-[11.5px] font-medium text-white clamp-2 leading-snug tsh">{post.title}</div>
                          <div className="flex items-center gap-1 mt-1 text-[9.5px] text-white/70">
                            <IFireF size={10} className="text-white/70" />{fmt(post.hot)}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
                <div className="flex justify-center py-4">
                  {loading ? <div className="w-6 h-6 spinner" />
                    : page < pages ? (
                      <button onClick={() => run(submitted, page + 1)} className="px-5 h-9 rounded-(--r-ctl) bg-s3 text-[12px] text-on/85 pressable">加载更多</button>
                    ) : <span className="text-[10.5px] text-dim">— 已经到底啦 —</span>}
                </div>
              </>
            ) : loading ? (
              <div className="flex justify-center py-12"><div className="w-8 h-8 spinner" /></div>
            ) : (
              <Empty icon={<ISearch size={26} />} title={err || "没有找到相关内容"} sub="换个关键词试试，比如「都市」「逆袭」"
                action="看看热榜" onAction={() => push({ kind: "ranks" })} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

/* ================= 排行榜 ================= */
const RANK_TABS = [
  { k: "hot", label: "热播榜", desc: "按热力指数排序" },
  { k: "recommend", label: "推荐榜", desc: "按推荐值排序" },
  { k: "potential", label: "潜力榜", desc: "按潜力值排序" },
] as const;

export function RankPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push, toast } = useStore();
  const [tab, setTab] = useState<"hot" | "recommend" | "potential">("hot");
  const [items, setItems] = useState<RankItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api.rank(tab)
      .then((res) => { if (alive) setItems(res?.items || []); })
      .catch((e) => { if (alive) { setItems([]); toast((e as Error).message || "榜单加载失败", "info"); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tab, toast]);

  const max = Math.max(1, ...items.map((x) => x.metric_value || 0));
  const meta = RANK_TABS.find((t) => t.k === tab)!;

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 relative overflow-hidden bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(90% 120% at 100% 0%, var(--p-pc) 0%, transparent 60%)", opacity: 0.32 }} />
        <div className="relative px-3 pt-2 pb-4">
          <button onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
          <div className="px-2 mt-1 flex items-end justify-between">
            <div>
              <div className="flex items-center gap-2">
                <span className="w-9 h-9 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center"><ITrophy size={20} /></span>
                <span className="text-[24px] font-bold tracking-wide text-on">HG 热榜</span>
              </div>
              <div className="text-[11px] text-mut mt-1">{meta.desc} · 每 10 分钟更新</div>
            </div>
          </div>
          <div className="flex bg-s3 rounded-(--r-ctl) p-1 mt-3">
            {RANK_TABS.map((t) => (
              <button key={t.k} onClick={() => setTab(t.k)}
                className={`flex-1 h-8 rounded-(--r-ctl) text-[12px] font-semibold transition-all ${tab === t.k ? "tonal elev-1" : "text-mut"}`}>{t.label}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex-1 scroll-y px-3.5 pt-3 pb-8">
        {loading ? (
          <div className="flex justify-center py-12"><div className="w-8 h-8 spinner" /></div>
        ) : items.length ? (
          items.map((it) => (
            <RankRow key={`${it.video_id}-${it.rank}`} item={it} metricMax={max}
              onOpen={() => push({ kind: "feed", videoIds: items.map((x) => String(x.video_id)), index: items.findIndex((x) => x.video_id === it.video_id), title: "HG 热榜" })} />
          ))
        ) : (
          <Empty icon={<ITrophy size={26} />} title="榜单暂时为空" sub="稍后再来看看，或者去首页刷刷推荐" />
        )}
        {wide && <div className="h-2" />}
      </div>
    </div>
  );
}