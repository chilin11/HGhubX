import { useRef, useState } from "react";
import { api, fmt } from "../api";
import type { Post, VideoCard } from "../types";
import { Masonry } from "./cards";
import { Empty, Img } from "./ui";
import { IBack, IClose, IFireF, ISearch } from "../icons";
import { TP_SEARCH_CATES, TP_SORTS, useProtocolValue } from "../protocol";

/** 栏目内就地搜索：不跳转全局搜索页，在当前栏目内直接搜索并就地展示结果。
 *  kind="post" 走 type=post（帖子，默认称谓吃瓜帖），kind="video" 走 type=video（短剧）。 */
export function InplaceSearch({ kind, postLabel = "吃瓜帖", scope, onOpenVideo, onOpenPost, onClose, wide }: {
  kind: "video" | "post";
  /** post 搜索里的内容称谓，默认沿用「吃瓜帖」，博客页可传「博客帖子」。 */
  postLabel?: string;
  /** 视频搜索范围；原创频道只显示 is_original=1 的条目。 */
  scope?: "original";
  onOpenVideo?: (v: VideoCard, list: VideoCard[]) => void;
  onOpenPost?: (p: Post) => void;
  onClose: () => void;
  wide?: boolean;
}) {
  /* thePorny 的排序/筛分类只有搜索页支持（站点分类页没有任何排序控件），
     所以在就地搜索里给这两个维度；黄果 AI 的搜索接口没有这两个参数，不显示。 */
  const isTp = useProtocolValue().protocol === "theporny";
  const showFilters = isTp && kind === "video" && scope !== "original";
  const [sort, setSort] = useState<string>("time");
  const [cate, setCate] = useState<string>("all");
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [items, setItems] = useState<VideoCard[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const busy = useRef(false);
  /* 请求序号：新关键词或清空时自增，过期请求的结果直接丢弃 */
  const seqRef = useRef(0);

  const run = async (keyword: string, p: number, sortOverride: string = sort, cateOverride: string = cate) => {
    if (p > 1 && busy.current) return;
    const seq = p === 1 ? ++seqRef.current : seqRef.current;
    busy.current = true;
    setLoading(true);
    try {
      const res = kind === "post"
        ? await api.searchPosts(keyword, p, 20)
        : await api.search(keyword, p, 20, "video", showFilters ? sortOverride : undefined, showFilters ? cateOverride : undefined);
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
        const scoped = scope === "original" ? list.filter((v) => v.is_original === 1) : list;
        setItems((prev) => {
          const base = p === 1 ? [] : prev;
          const seen = new Set(base.map((x) => x.id));
          return [...base, ...scoped.filter((x) => !seen.has(x.id))];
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

  const submit = (k: string) => {
    const kk = k.trim();
    /* thePorny 的搜索页允许不带关键词，用站点自己的 `keywords:"1"` 表示「全部」，
       这样「按最新/最热浏览」才成立；其它源仍然要求输入关键词。 */
    if (!kk && !showFilters) return;
    setSubmitted(kk || "全部");
    setItems([]);
    setPosts([]);
    setPage(0);
    setPages(1);
    run(kk, 1);
  };

  /* 切排序 / 切分类：必须把新值直接传进 run，state 是异步的。
     还没搜过就直接点排序 = 按该排序浏览全部（站点的 keywords:"1"）。 */
  const pickSort = (value: string) => {
    if (value === sort) return;
    setSort(value);
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    if (submitted) run(submitted === "全部" ? "" : submitted, 1, value, cate);
    else if (showFilters) { setSubmitted("全部"); run("", 1, value, cate); }
  };

  const pickCate = (value: string) => {
    if (value === cate) return;
    setCate(value);
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    if (submitted) run(submitted === "全部" ? "" : submitted, 1, sort, value);
    else if (showFilters) { setSubmitted("全部"); run("", 1, sort, value); }
  };

  const count = kind === "post" ? posts.length : items.length;
  const videoLabel = scope === "original" ? "原创" : "短剧";

  return (
    <div className="absolute inset-0 z-20 bg-bg flex flex-col">
      <div className="shrink-0 px-4 pb-3 flex items-center gap-2.5 bg-s1" style={{ paddingTop: "calc(var(--sat, 0px) + 12px)" }}>
        <button onClick={onClose} className="w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable" aria-label="退出搜索"><IBack size={19} /></button>
        <form className="flex-1 flex items-center gap-2 h-11 rounded-(--r-ctl) bg-s3 px-3.5 focus-within:bg-s4 transition-colors"
          onSubmit={(e) => { e.preventDefault(); submit(q); }}>
          <ISearch size={17} className="text-mut shrink-0" />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={kind === "post" ? `搜索${postLabel}…` : `搜索${videoLabel}…`}
            className="flex-1 min-w-0 bg-transparent text-[13.5px] text-on placeholder-dim outline-none" />
          {q && <button type="button" onClick={() => { seqRef.current++; busy.current = false; setLoading(false); setErr(null); setQ(""); setSubmitted(""); setItems([]); setPosts([]); }} className="w-5 h-5 rounded-full bg-s4 flex items-center justify-center text-mut pressable"><IClose size={11} /></button>}
        </form>
      </div>

      {showFilters && (
        <div className="shrink-0 bg-s1 px-4 pb-2.5 flex flex-col gap-2">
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

      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {!submitted ? (
          <div className="flex justify-center py-20"><span className="text-[12px] text-mut">{kind === "post" ? `输入关键词，在本栏目内搜索${postLabel}` : showFilters ? "输入关键词搜索，或直接按最新/最热浏览全部" : `输入关键词，在本栏目内搜索${videoLabel}`}</span></div>
        ) : loading && !count ? (
          <div className="flex justify-center py-12"><div className="w-8 h-8 spinner" /></div>
        ) : count ? (
          kind === "post" ? (
            <>
              <div className="text-[11.5px] text-mut mb-2.5">「{submitted}」共 <span className="text-primary font-bold">{count}</span> 条{postLabel}</div>
              <div className={`${wide ? "columns-3 xl:columns-4" : "columns-2"} gap-2`}>
                {posts.map((post) => (
                  <button key={post.id} onClick={() => onOpenPost?.(post)}
                    className="w-full break-inside-avoid mb-2 relative rounded-(--r-sm) overflow-hidden bg-s1 elev-1 pressable block" style={{ paddingTop: "128%" }}>
                    <Img src={post.cover} />
                    <div className="absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-black/90 via-black/40 to-transparent" />
                    <div className="absolute inset-x-0 bottom-0 p-2">
                      <div className="text-[11.5px] font-medium text-white clamp-2 leading-snug tsh">{post.title}</div>
                      <div className="flex items-center gap-1 mt-1 text-[9.5px] text-white/70"><IFireF size={10} className="text-white/70" />{fmt(post.hot)}</div>
                    </div>
                  </button>
                ))}
              </div>
              <div className="flex justify-center py-4">
                {loading ? <div className="w-6 h-6 spinner" /> : page < pages ? <button onClick={() => run(submitted, page + 1)} className="px-5 h-9 rounded-(--r-ctl) bg-s3 text-[12px] text-on/85 pressable">加载更多</button> : <span className="text-[10.5px] text-dim">— 已经到底啦 —</span>}
              </div>
            </>
          ) : (
            <>
              <div className="text-[11.5px] text-mut mb-2.5">「{submitted}」共 <span className="text-primary font-bold">{count}</span> 条{videoLabel}</div>
              <Masonry videos={items} wide={wide} onOpen={(v) => onOpenVideo?.(v, items)} />
              <div className="flex justify-center py-4">
                {loading ? <div className="w-6 h-6 spinner" /> : page < pages ? <button onClick={() => run(submitted, page + 1)} className="px-5 h-9 rounded-(--r-ctl) bg-s3 text-[12px] text-on/85 pressable">加载更多</button> : <span className="text-[10.5px] text-dim">— 已经到底啦 —</span>}
              </div>
            </>
          )
        ) : (
          <Empty icon={<ISearch size={26} />} title={err || "没有找到相关内容"} sub="换个关键词试试" />
        )}
      </div>
    </div>
  );
}