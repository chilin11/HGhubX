/* 视频源下拉切换夹具：验证「下拉能选到两个内置源，并且切换后整套 UI 跟着变」。
 *
 * 覆盖的链路（与生产同一份代码）：
 *   SourcePicker 展开 → 列出全部源 → 点选 → 确认框 → api.line_set
 *   → hg:line-changed → store.lineEpoch++ → api_protocol 重读 → 首页/分类换形态
 *
 * Tauri IPC 用内存模拟：line_state 返回 currentBase，line_set 改它并回新地址。
 */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { AppProvider, useStore } from "../src/store";
import Home from "../src/pages/Home";
import Category from "../src/pages/Category";
import { ToastHost } from "../src/components/ui";
import "../src/index.css";

const HG = "https://huangguoai.com";
const TP = "https://theporny.com";

const TP_CATEGORIES = [
  { id: "recent", name: "国产91大神" },
  { id: "c0", name: "国产传媒全集" },
  { id: "japan", name: "日本高清AV" },
];

const hgCard = (n: number) => ({
  id: n, title: `短剧 ${n}`, cover: "", tags: [], score: 8, episode_count: 3, total_episodes: 3,
  hot: n, like_count: 0, collect_count: 0, comment_count: 0, is_finished: true, is_original: 1,
});

const tpCard = (n: number) => ({
  id: `65f0${String(n).padStart(8, "0")}`, title: `单片 ${n}`, cover: "", tags: [], score: 0,
  episode_count: 1, total_episodes: 1, hot: n, like_count: 0, collect_count: 0, comment_count: 0,
  is_finished: true, is_original: 1,
});

const fixture = {
  currentBase: HG,
  calls: [] as { cmd: string; args: Record<string, unknown> }[],
  switchCount: 0,
};
Object.assign(window, { sourceSwitchFixture: fixture });

const paged = (items: unknown[]) => ({ items, pagination: { page: 1, pages: 2, size: items.length, total: items.length } });

Object.assign(window, {
  __TAURI_INTERNALS__: {
    invoke(cmd: string, args: Record<string, unknown> = {}) {
      fixture.calls.push({ cmd, args });
      const isTp = fixture.currentBase === TP;
      switch (cmd) {
        case "app_boot":
          return Promise.resolve({ user: null, logged_in: false, base: fixture.currentBase, strict_security: true });
        case "api_protocol":
          return Promise.resolve({
            protocol: isTp ? "theporny" : "hg",
            base: fixture.currentBase,
            categories: isTp ? TP_CATEGORIES : [],
          });
        case "line_state":
          return Promise.resolve({ base: fixture.currentBase, default: HG, fixed: [] });
        case "line_set": {
          const next = String(args.url);
          fixture.currentBase = next;
          fixture.switchCount += 1;
          return Promise.resolve(next);
        }
        case "api_feed":
          return Promise.resolve(paged(isTp ? [1, 2, 3].map(tpCard) : [1, 2, 3].map(hgCard)));
        case "api_category":
          return Promise.resolve(paged(isTp ? [11, 12].map(tpCard) : [11, 12].map(hgCard)));
        case "api_video": {
          const id = String(args.id);
          return Promise.resolve({
            id, title: `条目 ${id}`, description: "", cover: "", tags: [], score: 8,
            episode_count: isTp ? 1 : 3, total_episodes: isTp ? 1 : 3,
            episodes: Array.from({ length: isTp ? 1 : 3 }, (_, i) => ({ ep_num: i + 1, title: `第${i + 1}集`, duration: 90, status: 1 })),
            counts: { collect: 0, comment: 0, hot: 0, like: 0 },
            author: { id: 1, name: "夹具作者" }, is_finished: true, is_original: 1,
          });
        }
        case "api_play": {
          const id = String(args.id);
          return Promise.resolve({
            id, ep_num: Number(args.ep) || 1, duration: 90, title: "第1集",
            video_url: "https://media.fixture.invalid/list.m3u8",
            streams: { main: "https://media.fixture.invalid/list.m3u8" },
          });
        }
        case "api_related":
          return Promise.resolve({ items: [] });
        case "api_original_videos":
        case "api_post_category":
          return Promise.resolve(paged([]));
        case "playback_log_status":
          return Promise.resolve({ enabled: false, path: null, error: null });
        case "debug_log":
          return Promise.resolve();
        default:
          return Promise.reject(`Unexpected IPC: ${cmd}`);
      }
    },
  },
});

function Fixture() {
  const view = new URLSearchParams(location.search).get("view") || "home";
  const { lineEpoch } = useStore();
  const [ready, setReady] = useState(false);
  // 等 AppProvider 把协议读回来，再渲染目标页（与真实 App 的时序一致）
  if (!ready) {
    window.setTimeout(() => setReady(true), 80);
    return <div id="booting" />;
  }
  return (
    <div key={lineEpoch} style={{ position: "relative", width: 900, height: 700 }}>
      {view === "category" ? <Category wide active /> : <Home active bottomInset={0} />}
    </div>
  );
}

createRoot(document.querySelector("#root")!).render(
  <AppProvider>
    <Fixture />
    <ToastHost />
  </AppProvider>,
);
