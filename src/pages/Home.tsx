import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Feed from "../components/Feed";
import { api } from "../api";
import type { VideoCard } from "../types";
import { useStore } from "../store";
import { IGrid, ISearch } from "../icons";
import { Empty } from "../components/ui";
import SourcePicker from "../components/SourcePicker";
import { Masonry } from "../components/cards";
import { TP_POOLS, capsOf, useProtocolValue } from "../protocol";

/* Fisher-Yates 洗牌：首页第一页随机打乱，避免每次进来都停在同一个 top1 */
function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export default function Home({ active, bottomInset }: { active: boolean; bottomInset: number }) {
  const { toast, lineEpoch, push, setTab } = useStore();
  const proto = useProtocolValue();
  const caps = capsOf(proto.protocol);
  /* 竖屏沉浸播放是短剧源的形态（多集、上下滑切集）；
     thePorny 是单片浏览型站点，首页应该是封面网格，点开才播。 */
  const immersive = caps.episodes;
  /* 首页内容池是 thePorny 独有的（站点的 5 个分区）；missav123 的首页每次都在变，
     没有固定分区，直接一页网格。 */
  const showPools = proto.protocol === "theporny";
  /* thePorny 首页的 5 个内容池（最新上传/当前热播/VIP专区/日本高清/站长推荐）。
     黄果 AI 没有这个概念，`pool` 一直是 undefined，行为不变。 */
  const [pool, setPool] = useState<string>(TP_POOLS[0].type);
  const poolRef = useRef(pool);
  poolRef.current = pool;
  const [items, setItems] = useState<VideoCard[]>([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  /* 正在进行的请求属于哪一代视频源；切源后旧请求不再阻塞、结果也不再写入 */
  const loadingRef = useRef<number | null>(null);
  /* 翻页失败退避：失败后 5 秒内不再因滚动触发重试，连续失败只提示一次 */
  const retryAt = useRef(0);
  const failStreak = useRef(0);
  const lineEpochRef = useRef(lineEpoch);
  lineEpochRef.current = lineEpoch;

  const load = useCallback(async (p: number): Promise<void> => {
    const requestEpoch = lineEpochRef.current;
    if (loadingRef.current === requestEpoch || (done && p > 1)) return;
    loadingRef.current = requestEpoch;
    setLoading(true);
    /* 重试时**不清空** error：清了界面会先闪成 spinner 再闪回同一条错误
       （用户看到的就是「重试一闪而过」）。清空只发生在换源/换内容池。 */
    try {
      const res = await api.feed(p, 30, showPools ? poolRef.current : undefined);
      if (requestEpoch !== lineEpochRef.current) return; // 旧视频源的结果，丢弃
      const list = res?.items || [];
      // 网格浏览不需要打乱：站点自己的顺序就是「最近更新」，打乱反而看不懂
      const ordered = immersive && p === 1 ? shuffle(list) : list;
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...ordered.filter((x) => !seen.has(x.id))];
      });
      setPage(p);
      /* 成功必须清掉上一次的错误：不清的话错误页会一直盖在内容上面
         （重试成功后应该回到正常列表）。 */
      setError("");
      failStreak.current = 0;
      retryAt.current = 0;
      if (!list.length || (res?.pagination && p >= res.pagination.pages)) setDone(true);
    } catch (e) {
      if (requestEpoch !== lineEpochRef.current) return;
      const message = (e as Error).message || "加载失败";
      setError(message);
      if (p > 1) retryAt.current = Date.now() + 5000;
      if (failStreak.current++ === 0) toast(message, "info");
    } finally {
      if (loadingRef.current === requestEpoch) {
        loadingRef.current = null;
        setLoading(false);
      }
    }
  }, [done, toast, immersive, showPools]);

  useEffect(() => { if (!items.length) load(1); /* eslint-disable-next-line */ }, []);

  /* 切换视频源后：首页清空并在新源上重新拉第 1 页（旧源的条目 id 在新源上不一定有效） */
  useEffect(() => {
    if (!lineEpoch) return;
    setItems([]);
    setPage(1);
    setDone(false);
    setError("");
    failStreak.current = 0;
    retryAt.current = 0;
    loadingRef.current = null;
    void load(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineEpoch]);

  /* 切内容池（thePorny 首页的「最新上传/当前热播/…」）：清空重拉第 1 页 */
  const changePool = (type: string) => {
    if (type === pool) return;
    setPool(type);
    poolRef.current = type;
    setItems([]);
    setPage(1);
    setDone(false);
    setError("");
    failStreak.current = 0;
    retryAt.current = 0;
    loadingRef.current = null;
    void load(1);
  };

  /* 协议刚就绪时形态可能刚确定（例如切到 thePorny 才知道要网格）：补拉一次 */
  const modeRef = useRef(immersive);
  useEffect(() => {
    if (modeRef.current === immersive) return;
    modeRef.current = immersive;
    setItems([]); setPage(1); setDone(false); setError(""); loadingRef.current = null;
    void load(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [immersive]);

  const ids = useMemo(() => items.map((v) => v.id), [items]);
  const openSources = () => push({ kind: "sources" });
  const openVideo = (v: VideoCard) =>
    push({ kind: "feed", videoIds: ids, index: ids.indexOf(v.id), title: "首页" });

  /* 网格模式的滚动加载 */
  const gridRef = useRef<HTMLDivElement>(null);
  const onGridScroll = () => {
    const el = gridRef.current;
    if (!el || loading || done || Date.now() < retryAt.current) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 400) void load(page + 1);
  };

  /* 首页加载失败：给「重试」和「切换视频源」两个出口。
   *
   * 这里不能靠负 margin 把「切换视频源」叠到 Empty 上方——Empty 自己有
   * `py-16`，它的内边距盒子会盖住叠上去的按钮，`elementsFromPoint` 命中的是
   * Empty 的 div 而不是按钮，点击直接被吃掉（表现就是「点了没反应」）。
   * 改成在同一个容器里纵向排列，两个按钮各自可点。 */
  const errorView = error ? (
    <div className="absolute inset-0 flex flex-col items-center justify-center bg-bg px-8">
      <Empty icon={<ISearch size={26} />} title={loading ? "正在重试…" : "首页加载失败"} sub={error}
        action={loading ? undefined : "重试"} onAction={() => { retryAt.current = 0; failStreak.current = 0; void load(1); }} />
      <button type="button" onClick={openSources}
        className="mt-3 px-6 h-10 rounded-(--r-ctl) bg-s3 text-[13px] font-semibold text-on pressable">
        切换视频源
      </button>
    </div>
  ) : null;

  /* 协议未就绪：还不知道该用哪种形态。此时先不挂载播放器，
     否则 thePorny 会先以「竖屏沉浸播放」出现一下，看起来就像首页自动播放了。 */
  if (!proto.ready) {
    return (
      <div className="absolute inset-0 bg-bg flex items-center justify-center">
        <div className="w-9 h-9 spinner" />
      </div>
    );
  }

  /* ── 浏览型站点（thePorny）：封面网格，点开才播 ── */
  if (!immersive) {
    return (
      <div className="absolute inset-0 bg-bg flex flex-col">
        <div className="shrink-0 flex items-center gap-2 px-3" style={{ paddingTop: "calc(var(--sat, 0px) + 8px)", paddingBottom: 8 }}>
          <SourcePicker />
          <span className="flex-1" />
          <button type="button" onClick={() => setTab("search")} className="w-9 h-9 rounded-full flex items-center justify-center text-on pressable" aria-label="搜索">
            <ISearch size={18} />
          </button>
        </div>

        {/* 站点首页的 5 个内容池（a1 `updateTitleNames()`）：最新上传 / 当前热播 /
            VIP专区 / 日本高清 / 站长推荐。切换即换内容池——这正是站点自身行为。
            只有 thePorny 有这套分区；missav123 的首页没有固定分区，不显示。 */}
        {showPools && <div className="shrink-0 flex gap-2 px-3 pb-2 scroll-x">
          {TP_POOLS.map((p) => (
            <button key={p.type} type="button" onClick={() => changePool(p.type)}
              className={`shrink-0 px-3.5 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${pool === p.type ? "tonal text-on-sec" : "bg-s3 text-mut"}`}
              style={pool === p.type ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{p.label}</button>
          ))}
        </div>}

        {items.length ? (
          <div ref={gridRef} onScroll={onGridScroll} className="flex-1 scroll-y px-2 pb-24">
            <Masonry videos={items} onOpen={openVideo} wide={false} gap="gap-1.5" />
            <div className="py-4 text-center text-[11px] text-dim">
              {loading ? "加载中…" : done ? "— 已经到底了 —" : error ? error : ""}
            </div>
          </div>
        ) : errorView ? errorView
          : !loading && done ? (
            <div className="flex-1 flex items-center justify-center">
              <Empty icon={<IGrid size={26} />} title="暂无视频" action="刷新" onAction={() => { setDone(false); void load(1); }} />
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center"><div className="w-9 h-9 spinner" /></div>
          )}
      </div>
    );
  }

  /* ── 短剧源（黄果 AI）：竖屏沉浸播放，保持原形态 ── */
  return (
    <div className="absolute inset-0 bg-black">
      {items.length ? (
        <Feed key={`home-${lineEpoch}`} videoIds={ids} mode="home" active={active} bottomInset={bottomInset}
          moreError={!loading && !done && page >= 1 && error ? error : ""}
          onRetryMore={() => { retryAt.current = 0; void load(page + 1); }}
          onNearEnd={() => { if (!loading && !done && Date.now() >= retryAt.current) load(page + 1); }} />
      ) : errorView ? errorView
        : !loading && done ? (
          <div className="absolute inset-0 flex items-center justify-center bg-bg">
            <Empty icon={<ISearch size={26} />} title="暂无视频" action="刷新" onAction={() => { setDone(false); void load(1); }} />
          </div>
        ) : (
          <div className="absolute inset-0 flex items-center justify-center"><div className="w-9 h-9 spinner" /></div>
        )}
      {/* 首页没有内容（加载中 / 失败 / 空）时 Feed 不在，顶部视频源下拉由这里提供，二者不会同时出现 */}
      {!items.length && active && (
        <div className="absolute z-40 left-3 pointer-events-none" style={{ top: "calc(var(--sat, 0px) + 6px)" }}>
          <SourcePicker />
        </div>
      )}
    </div>
  );
}
