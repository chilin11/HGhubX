import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Feed from "../components/Feed";
import { api } from "../api";
import type { VideoCard } from "../types";
import { useStore } from "../store";
import { ISearch } from "../icons";
import { Empty } from "../components/ui";
import SourcePicker from "../components/SourcePicker";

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
  const { toast, lineEpoch, push } = useStore();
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
    setError("");
    try {
      const res = await api.feed(p, 30);
      if (requestEpoch !== lineEpochRef.current) return; // 旧视频源的结果，丢弃
      const list = res?.items || [];
      const ordered = p === 1 ? shuffle(list) : list;
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...ordered.filter((x) => !seen.has(x.id))];
      });
      setPage(p);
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
  }, [done, toast]);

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

  const ids = useMemo(() => items.map((v) => v.id), [items]);
  const openSources = () => push({ kind: "sources" });

  return (
    <div className="absolute inset-0 bg-black">
      {items.length ? (
        <Feed key={`home-${lineEpoch}`} videoIds={ids} mode="home" active={active} bottomInset={bottomInset}
          moreError={!loading && !done && page >= 1 && error ? error : ""}
          onRetryMore={() => { retryAt.current = 0; void load(page + 1); }}
          onNearEnd={() => { if (!loading && !done && Date.now() >= retryAt.current) load(page + 1); }} />
      ) : !loading && error ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-bg">
          <Empty icon={<ISearch size={26} />} title="首页加载失败" sub={error} action="重试" onAction={() => void load(1)} />
          <button type="button" onClick={openSources} className="-mt-10 text-[12.5px] text-primary pressable">切换视频源</button>
        </div>
      ) : !loading && done ? (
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
