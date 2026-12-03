import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmt } from "../api";
import type { Post, VideoCard } from "../types";
import { useStore } from "../store";
import { Masonry, RowCard } from "../components/cards";
import type { DirectoryEntry } from "../types";
import { InplaceSearch } from "../components/InplaceSearch";
import { Empty, Img } from "../components/ui";
import { IBack, IChevR, IGlobe, IGrid, ISearch, ITrophy } from "../icons";
import { capsOf, categoriesOf, useProtocol, useProtocolValue, type ProtocolCategory } from "../protocol";

/** 黄果 AI 的固定频道（带副标题）；thePorny 的分类由后端下发，没有副标题。 */
export const CHANNELS = [
  { cate: "ai-duanju", name: "AI成人短剧", desc: "高能反转 · 一口气看完" },
  { cate: "ai-manju", name: "AI成人漫剧", desc: "国创漫剧 · 每周更新" },
  { cate: "original", name: "原创", desc: "原创 · 独家好剧" },
] as const;

/* ================= 分类总览 ================= */
export default function Category({ wide, active }: { wide: boolean; active: boolean }) {
  const { push, lineEpoch } = useStore();
  const proto = useProtocol();
  const caps = capsOf(proto.protocol);
  /* 分类来源：黄果 AI 用前端写死的三频道；thePorny / missav123 用后端下发的
     （站点自己的分类表——thePorny 是 cvideoCategories，missav 是固定路径分类）。 */
  const channels: { cate: string; name: string; desc: string }[] =
    proto.protocol === "hg"
      ? CHANNELS.map((c) => ({ cate: c.cate, name: c.name, desc: c.desc }))
      : categoriesOf(proto).map((c: ProtocolCategory) => ({
          cate: c.id,
          name: c.name,
          desc: proto.protocol === "missav" ? "可一直翻页" : "单片视频",
        }));
  const [rows, setRows] = useState<Record<string, VideoCard[]>>({});
  const [posts, setPosts] = useState<Post[]>([]);
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const mounted = useRef(false);
  const started = useRef(false);
  const pending = useRef(new Set<string>());
  const errorsRef = useRef(errors);
  errorsRef.current = errors;
  const lineEpochRef = useRef(lineEpoch);
  lineEpochRef.current = lineEpoch;
  const retryKeys = useRef(new Set<string>());

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadPreview = useCallback(async (key: string): Promise<void> => {
    if (pending.current.has(key)) return;
    const requestEpoch = lineEpochRef.current;
    pending.current.add(key);
    setLoading(m => ({ ...m, [key]: true }));
    setErrors(m => ({ ...m, [key]: "" }));
    try {
      if (key === "posts") {
        const result = await api.postCategory("remen-chigua", 1, 8, "latest");
        // 旧视频源的结果不写入（切源后会在新源上重拉）
        if (mounted.current && requestEpoch === lineEpochRef.current) setPosts(result?.items || []);
      } else {
        const result = key === "original"
          ? await api.originalVideos("all", 1, 8, "new")
          : await api.category(key, 1, 8, "latest");
        if (mounted.current && requestEpoch === lineEpochRef.current) setRows(m => ({ ...m, [key]: result?.items || [] }));
      }
    } catch (error) {
      const stale = requestEpoch !== lineEpochRef.current;
      if (mounted.current && !stale) setErrors(m => ({ ...m, [key]: (error as Error).message || "加载失败" }));
      /* 请求在旧线路上发出、期间线路已切换：等 finally 里用新线路补拉一次 */
      if (stale) retryKeys.current.add(key);
    } finally {
      pending.current.delete(key);
      if (mounted.current) setLoading(m => ({ ...m, [key]: false }));
      const retry = retryKeys.current.delete(key);
      if (retry && mounted.current) void loadPreview(key);
    }
  }, []);

  /* 让 effect 依赖「频道清单 + 能力」而不是只在 active 变化时跑一次。
   *
   * 关键：协议是异步读回来的。首帧 protocol 还是 hg 的兜底值，此时若就锁定
   * started.current，等 thePorny 的 20 个分类回来后不会被加载 —— 表现就是「分类显示不全」。 */
  const channelKey = channels.map((c) => c.cate).join(",");

  useEffect(() => {
    if (!active) return;
    // 浏览型站点（thePorny）不给每个分类拉预览，改成分类清单页，点进去再加载
    if (!caps.episodes) return;
    if (started.current) return;
    // 协议还没就绪就先不锁门，等 channelKey 变了再进来
    if (!proto.ready) return;
    started.current = true;
    channels.forEach(c => { void loadPreview(c.cate); });
    if (caps.posts) void loadPreview("posts");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, proto.ready, channelKey, caps.posts, caps.episodes, loadPreview]);

  /* 切换视频源后：清空旧源的预览，已打开过分类就在新源上全部重新加载 */
  useEffect(() => {
    if (!lineEpoch) return;
    setRows({});
    setPosts([]);
    setErrors({});
    if (!started.current) return;
    if (!caps.episodes) return;
    [...channels.map(c => c.cate), ...(caps.posts ? ["posts"] : [])].forEach(key => {
      if (pending.current.has(key)) retryKeys.current.add(key);
      else void loadPreview(key);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineEpoch, channelKey, loadPreview]);

  /* 协议未就绪时先不渲染：thePorny 的分类是后端给的，
     提前按黄果 AI 的三频道画出来会闪一下再变，看起来像「分类显示不全」。 */
  if (!proto.ready) {
    return (
      <div className="absolute inset-0 bg-bg flex items-center justify-center">
        <div className="w-9 h-9 spinner" />
      </div>
    );
  }

  /* ── 浏览型站点（thePorny）：分类清单，点进去再加载 ──
     它有 20 个分类，一次性渲染 20 组「预览行」既慢又没意义（单片站点需要的是分类目录）。 */
  if (!caps.episodes) {
    return (
      <div className="absolute inset-0 bg-bg flex flex-col">
        <div className="shrink-0 px-4 pb-1" style={{ paddingTop: "calc(var(--sat, 0px) + 14px)" }}>
          <div className="flex items-end gap-2.5">
            <span className="text-[24px] font-bold text-on leading-none">分类</span>
            <span className="text-[11px] text-mut pb-0.5">{channels.length} 个分类</span>
          </div>
        </div>
        <div className="flex-1 scroll-y pb-24 pt-2">
          {channels.map((c, i) => (
            <button key={c.cate} type="button"
              onClick={() => push({ kind: "channel", cate: c.cate, name: c.name })}
              className="w-full flex items-center gap-2.5 px-4 py-3 text-left pressable a-rise"
              style={{ animationDelay: `${Math.min(i * 25, 250)}ms` }}>
              <span className="w-[36px] h-[36px] rounded-(--r-sm) tonal flex items-center justify-center shrink-0 text-primary">
                <IGrid size={18} strokeWidth={1.9} />
              </span>
              <span className="flex-1 min-w-0">
                <span className="block text-[14.5px] font-semibold text-on leading-tight truncate">{c.name}</span>
              </span>
              <IChevR size={15} className="text-mut shrink-0" />
            </button>
          ))}
          {!channels.length && (
            <div className="px-4 py-8 text-center text-[12px] text-dim">这个源没有提供分类</div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 px-4 pb-1" style={{ paddingTop: "calc(var(--sat, 0px) + 14px)" }}>
        <div className="flex items-end gap-2.5">
          <span className="text-[24px] font-bold text-on leading-none">分类</span>
          <span className="text-[11px] text-mut pb-0.5">{channels.length + (caps.posts ? 1 : 0)} 个频道 · 每周持续上新</span>
        </div>
      </div>

      <div className="flex-1 scroll-y pb-24 pt-2">
        {/* 排行榜入口：只在移动端显示（底部导航没有排行榜，桌面侧栏已有） */}
        {!wide && caps.ranks && (
          <button onClick={() => push({ kind: "ranks" })}
            className="mx-4 mb-2.5 w-[calc(100%-2rem)] flex items-center gap-3 rounded-(--r-md) bg-s2 p-3.5 text-left pressable elev-1">
            <span className="w-10 h-10 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center shrink-0"><ITrophy size={20} /></span>
            <span className="flex-1">
              <span className="block text-[14.5px] font-semibold text-on">排行榜</span>
              <span className="block text-[10.5px] text-mut mt-0.5">热播榜 · 推荐榜 · 潜力榜</span>
            </span>
            <IChevR size={16} className="text-mut" />
          </button>
        )}

        {/* 专题 + 标签入口（thePorny 没有这两个维度） */}
        {caps.topics && <div className="mx-4 mb-5 grid grid-cols-2 gap-2.5">
          <button onClick={() => push({ kind: "topics" })}
            className="flex items-center gap-2.5 rounded-(--r-md) bg-s2 p-3 text-left pressable elev-1">
            <span className="w-9 h-9 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center shrink-0"><IGrid size={18} /></span>
            <span className="flex-1">
              <span className="block text-[13.5px] font-semibold text-on">专题</span>
              <span className="block text-[10px] text-mut mt-0.5">精选专辑合集</span>
            </span>
            <IChevR size={14} className="text-mut" />
          </button>
          <button onClick={() => push({ kind: "tags" })}
            className="flex items-center gap-2.5 rounded-(--r-md) bg-s2 p-3 text-left pressable elev-1">
            <span className="w-9 h-9 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center shrink-0"><IGlobe size={18} /></span>
            <span className="flex-1">
              <span className="block text-[13.5px] font-semibold text-on">标签</span>
              <span className="block text-[10px] text-mut mt-0.5">按题材找片</span>
            </span>
            <IChevR size={14} className="text-mut" />
          </button>
        </div>}

        {channels.map((c, ci) => {
          const list = rows[c.cate] || [];
          return (
            <section key={c.cate} aria-label={c.name} className="mb-5 a-rise" style={{ animationDelay: `${Math.min(ci * 50, 300)}ms` }}>
              <button onClick={() => push({ kind: "channel", cate: c.cate, name: c.name })}
                className="w-full flex items-center gap-2.5 px-4 mb-2.5 text-left pressable group">
                <span className="w-[36px] h-[36px] rounded-(--r-sm) tonal flex items-center justify-center shrink-0 text-primary">
                  <IGrid size={19} strokeWidth={1.9} />
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-[15.5px] font-semibold text-on leading-tight">{c.name}</span>
                  <span className="block text-[10.5px] text-mut mt-0.5 truncate">{c.desc}</span>
                </span>
                <span className="flex items-center gap-0.5 text-[11.5px] text-mut group-hover:text-primary transition-colors">
                  全部<IChevR size={14} />
                </span>
              </button>
              <div className="scroll-x flex gap-2.5 px-4 snap-x">
                {list.map((v) => (
                  <RowCard key={v.id} v={v} onOpen={() => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: c.name })} />
                ))}
                {list.length > 0 && <MoreCard onOpen={() => push({ kind: "channel", cate: c.cate, name: c.name })} />}
                {!list.length && <PreviewStatus name={c.name} loading={loading[c.cate] !== false} error={errors[c.cate]} onRetry={() => void loadPreview(c.cate)} />}
              </div>
            </section>
          );
        })}

        {/* 吃瓜（thePorny 没有帖子） */}
        {caps.posts && <section aria-label="吃瓜" className="mb-5 a-rise">
          <button onClick={() => push({ kind: "posts" })}
            className="w-full flex items-center gap-2.5 px-4 mb-2.5 text-left pressable group">
            <span className="w-[36px] h-[36px] rounded-(--r-sm) tonal flex items-center justify-center shrink-0 text-primary">
              <IGrid size={19} strokeWidth={1.9} />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-[15.5px] font-semibold text-on leading-tight">吃瓜</span>
              <span className="block text-[10.5px] text-mut mt-0.5 truncate">圈内爆料 · 每日更新</span>
            </span>
            <span className="flex items-center gap-0.5 text-[11.5px] text-mut group-hover:text-primary transition-colors">
              全部<IChevR size={14} />
            </span>
          </button>
          <div className="scroll-x flex gap-2.5 px-4 snap-x">
            {posts.map((post) => (
              <button key={post.id} onClick={() => push({ kind: "post", id: post.id })}
                className="w-[104px] shrink-0 text-left snap-start pressable">
                <div className="relative w-full rounded-(--r-sm) overflow-hidden bg-s1 elev-1" style={{ paddingTop: "133%" }}>
                  <Img src={post.cover} />
                  <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/75 to-transparent" />
                  <span className="absolute bottom-1.5 right-1.5 text-[9px] font-semibold text-white/90 tsh">{fmt(post.hot)}</span>
                </div>
                <div className="mt-1.5 text-[11.5px] font-medium text-on clamp-1 leading-tight">{post.title}</div>
              </button>
            ))}
            {posts.length > 0 && <MoreCard onOpen={() => push({ kind: "posts" })} />}
            {!posts.length && <PreviewStatus name="吃瓜" loading={loading.posts !== false} error={errors.posts} onRetry={() => void loadPreview("posts")} />}
          </div>
        </section>}

        <div className="px-4 text-center text-[10.5px] text-dim pt-1">— 已展示全部频道 —</div>
      </div>
      {wide && <div />}
    </div>
  );
}

/* 行尾「更多」：与 RowCard 同尺寸，点按与行标题「全部」相同 */
function MoreCard({ onOpen }: { onOpen: () => void }) {
  return (
    <button onClick={onOpen} aria-label="查看全部" className="w-[104px] shrink-0 text-left snap-start pressable">
      <div className="relative w-full rounded-(--r-sm) overflow-hidden bg-s2 elev-1" style={{ paddingTop: "133%" }}>
        <span className="absolute inset-0 flex items-center justify-center gap-0.5 text-[12px] font-semibold text-mut">
          查看全部<IChevR size={14} />
        </span>
      </div>
    </button>
  );
}

function PreviewStatus({ name, loading, error, onRetry }: { name: string; loading: boolean; error?: string; onRetry: () => void }) {
  return <div className="h-[150px] flex flex-col justify-center items-start gap-2 text-[11.5px] text-dim px-1">
    <span>{loading ? "加载中…" : error || "暂无内容"}</span>
    {!loading && error && <button aria-label={`重试${name}`} onClick={onRetry} className="text-primary pressable">重试</button>}
  </div>;
}

/* ================= 频道详情页 ================= */
const CHANNEL_SORTS = [
  { value: "latest", label: "最近更新" },
  { value: "hot_window", label: "当前热播" },
  { value: "random", label: "精选推荐" },
] as const;

const ORIGINAL_CATES = [
  { value: "all", label: "全部原创" },
  { value: "ai-manju", label: "原创漫剧" },
  { value: "ai-duanju", label: "原创短剧" },
] as const;

const originalSort = (cate: (typeof ORIGINAL_CATES)[number]["value"]) =>
  cate === "all" ? "new" : "latest";

export function ChannelPage({ cate, name, onBack, wide }: { cate: string; name: string; onBack: () => void; wide: boolean }) {
  const { push } = useStore();
  /* 三个源的「排序」语义不同：
   *  - 黄果 AI：服务端 sort 参数（latest / hot_window / random）
   *  - thePorny：**分类页没有任何排序**（站点 `/videos?type=` 的 DOM 里没有排序控件，
   *    带 sort/sortBy/order 参数也照样只发 `/sevenVideos?page=&type=`）。
   *    它的「最新/最热」在搜索页，内容池在首页，分类页就是个纯列表。
   *  - missav123：分类页只有 `?page=N`，没有任何排序参数。 */
  const protocol = useProtocolValue().protocol;
  const isTp = protocol === "theporny";
  /* 只有黄果 AI 认 `sort`；另外两个源传了会被忽略甚至报错，干脆不传。 */
  const supportsSort = protocol === "hg";
  const [searching, setSearching] = useState(false);
  const [serverSort, setServerSort] = useState<(typeof CHANNEL_SORTS)[number]["value"]>("latest");
  const [originalCate, setOriginalCate] = useState<(typeof ORIGINAL_CATES)[number]["value"]>("all");
  /* 二级目录（missav 的「女优」「类别」）：站点上这两页只是目录，
   * 要先选中一个条目才进视频列表。 */
  const [directories, setDirectories] = useState<DirectoryEntry[]>([]);
  /* 当前选中的条目（`<目录>/<条目>`），空串表示还停在目录选择页 */
  const [picked, setPicked] = useState("");
  const effectiveCate = picked || cate;
  /* 选中条目后标题显示条目名（`女优` → 具体女优名）。
     选中后 `directories` 会被清空，所以名称在点击时就记下来。 */
  const [pickedName, setPickedName] = useState("");
  const directoryLabel = pickedName || directories.find((d) => d.id === picked)?.name || name;
  const [pageItems, setPageItems] = useState<VideoCard[][]>([]);
  const items = pageItems.flat();
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const busy = useRef(false);
  const requestSeq = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);

  const loadMore = async (
    reset = false,
    sortOverride: string = serverSort,
    originalCateOverride = originalCate,
  ) => {
    const seq = reset ? ++requestSeq.current : requestSeq.current;
    if (!reset && (busy.current || page >= pages)) return;
    busy.current = true;
    setLoading(true);
    try {
      const next = reset ? 1 : page + 1;
      /* missav 的二级目录（女优 / 类别）只有 `api.category` 会返回 `directories`。
         这里把返回类型放宽，任何分支拿到目录都按目录处理——不要依赖
         `protocol === "missav"` 这个判断：协议信息还没到时它会是默认值，
         目录就会被当成空列表，界面上只剩「共 0 部」。 */
      type CatResult = {
        items: VideoCard[];
        pagination: { page: number; pages: number; size: number; total: number };
        directories?: DirectoryEntry[];
      };
      const res: CatResult =
        protocol === "missav" || isTp
          ? await api.category(effectiveCate, next, 20)
          : cate === "original"
            ? await api.originalVideos(originalCateOverride, next, 20, originalSort(originalCateOverride))
            : await api.category(cate, next, 20, sortOverride);
      const dirs = res.directories;
      if (seq !== requestSeq.current) return;
      // 目录页：只收条目，不进视频网格
      if (dirs?.length) {
        setDirectories(dirs);
        setPageItems([]);
        setPage(1);
        setPages(1);
        setErr(null);
        return;
      }
      setDirectories([]);
      setPageItems((prev) => {
        const base = reset ? [] : prev;
        const seen = new Set(base.flat().map((x) => x.id));
        return [...base, (res?.items || []).filter((x) => !seen.has(x.id))];
      });
      setPage(next);
      setPages(res?.pagination?.pages || next);
      setErr(null);
    } catch (e) {
      if (seq === requestSeq.current) setErr((e as Error).message || "加载失败");
    } finally {
      if (seq === requestSeq.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  };

  const changeServerSort = (value: (typeof CHANNEL_SORTS)[number]["value"]) => {
    if (value === serverSort) return;
    setServerSort(value);
    setPageItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void loadMore(true, value);
  };

  const changeOriginalCate = (value: (typeof ORIGINAL_CATES)[number]["value"]) => {
    if (value === originalCate) return;
    setOriginalCate(value);
    setPageItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void loadMore(true, originalSort(value), value);
  };

  useEffect(() => { void loadMore(true); /* eslint-disable-next-line */ }, [effectiveCate]);
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) void loadMore(); }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pages]);

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="px-3 pt-2 pb-3 flex items-center gap-2.5">
          <button onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
          <span className="w-[40px] h-[40px] rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center"><IGrid size={21} strokeWidth={1.9} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-[17px] font-bold text-on leading-tight">
              {picked ? directoryLabel : name}
            </div>
            <div className="text-[10.5px] text-mut">
              {directories.length && !items.length
                ? `${directories.length} 个条目 · 选一个查看`
                : `共 ${items.length} 部 · 已加载 ${page}/${Math.max(pages, 1)} 页`}
            </div>
          </div>
          <button onClick={() => setSearching(true)} aria-label={cate === "original" ? "搜索原创" : "搜索短剧"} className="w-9 h-9 shrink-0 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><ISearch size={19} /></button>
        </div>
        {cate === "original" && (
          <div className="px-4 pb-2 flex gap-2">
            {ORIGINAL_CATES.map((s) => (
              <button key={s.value} onClick={() => changeOriginalCate(s.value)}
                className={`px-4 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${originalCate === s.value ? "tonal text-on-sec" : "bg-s3 text-mut"}`}
                style={originalCate === s.value ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{s.label}</button>
            ))}
          </div>
        )}
        {picked && (
          <div className="px-4 pb-2">
            <button onClick={() => { setPicked(""); setPickedName(""); setPageItems([]); setPage(0); setPages(1); }}
              className="flex items-center gap-1.5 h-8 px-3 rounded-(--r-ctl) bg-s3 text-[12px] font-semibold text-mut pressable">
              <IBack size={14} />返回{name}
            </button>
          </div>
        )}
        {/* 只有黄果 AI 有服务端排序；thePorny / missav123 的分类页在站点上就是纯列表 */}
        {cate !== "original" && supportsSort && (
          <div className="px-4 pb-3 flex gap-2 scroll-x">
            {CHANNEL_SORTS.map((s) => (
              <button key={s.value} onClick={() => changeServerSort(s.value)}
                className={`shrink-0 px-4 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${serverSort === s.value ? "tonal text-on-sec" : "bg-s3 text-mut"}`}
                style={serverSort === s.value ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{s.label}</button>
            ))}
          </div>
        )}
      </div>
      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {directories.length && !items.length ? (
          /* 二级目录：女优 / 类别 —— 站点这两页本身没有视频，必须先选条目 */
          <div className="grid grid-cols-2 gap-2">
            {directories.map((d) => (
              <button key={d.id} onClick={() => { setPickedName(d.name); setPicked(d.id); setPageItems([]); setPage(0); setPages(1); }}
                className="h-11 px-3 rounded-(--r-sm) bg-s2 text-[12.5px] font-medium text-on text-left truncate pressable">
                {d.name}
              </button>
            ))}
          </div>
        ) : items.length ? (
          <Masonry videos={items} wide={wide} onOpen={(v) => push({ kind: "feed", videoIds: items.map((x) => x.id), index: items.findIndex((x) => x.id === v.id), title: name })} />
        ) : err ? (
          <Empty icon={<IGrid size={26} />} title="加载失败" sub={err} action="重试" onAction={() => void loadMore(true)} />
        ) : (
          <div className="flex justify-center py-10"><div className="w-8 h-8 spinner" /></div>
        )}
        <div ref={sentinel} className="h-10" />
        {loading && <div className="flex justify-center py-3"><div className="w-6 h-6 spinner" /></div>}
        {!loading && page >= pages && items.length > 0 && (
          <div className="text-center text-[10.5px] text-dim py-3">— 已经到底啦 —</div>
        )}
      </div>
      {searching && <InplaceSearch kind="video" scope={cate === "original" ? "original" : undefined} wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list) => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: `搜索 · ${name}` })} />}
    </div>
  );
}
