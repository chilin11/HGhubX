/* missav123 源联调夹具：用 src-tauri/src/missav.rs 解析出的真实形状驱动真实 UI。
 *
 * 目的：不是测网络，而是测**适配层输出**喂给真实组件后是否成立：
 *   - 分类来自后端（thePorny 的 cvideoCategories），不是前端写死的三频道
 *   - 单片视频：不出现「选集 / 第 1/1 集 / 上下划切集」
 *   - 吃瓜帖、榜单、专题、标签入口全部隐藏（该源没有这些能力）
 *   - 字符串视频 id 能一路贯穿列表 → 详情 → 播放
 */
import { createRoot } from "react-dom/client";
import { AppProvider, useStore } from "../src/store";
import { ChannelPage } from "../src/pages/Category";
import { ToastHost } from "../src/components/ui";
import Home from "../src/pages/Home";
import Search from "../src/pages/Search";
import Category from "../src/pages/Category";
import Feed from "../src/components/Feed";
import "../src/index.css";

/* thePorny 的分类（站点 cvideoCategories 的子集，顺序与站点一致） */
const CATEGORIES = [
  { id: "release", name: "新作上市" },
  { id: "new", name: "最近更新" },
  { id: "chinese-subtitle", name: "中文字幕" },
  { id: "uncensored-leak", name: "无码流出" },
  /* 这两个是二级目录：站点上本身没有视频，要先选条目 */
  { id: "actresses", name: "女优" },
  { id: "genres", name: "类别" },
];

const M3U8 = "https://media.fixture.invalid/theporny/index.m3u8";

/* tp::to_card 的输出形状：id 是**字符串**，恒 1 集 */
const card = (n: number) => ({
  id: `siro-${String(5770 + n)}`,
  title: `示例视频 ${n}`,
  cover: "",
  description: "",
  tags: ["国产", "原创"],
  score: 0,
  episode_count: 1,
  total_episodes: 1,
  duration: "24:35",
  hot: 1000 + n,
  like_count: 0,
  collect_count: 0,
  comment_count: 0,
  is_finished: true,
  is_original: 1,
  created_at: "2024-11-30 20:53:20",
  author: { id: 0, name: "示例作者" },
});

const CARDS = Array.from({ length: 6 }, (_, i) => card(i + 1));

/* tp::to_detail 的输出形状 */
const detail = (id: string) => ({
  id,
  title: `示例视频 ${id.slice(-1)}`,
  description: "",
  cover: "",
  tags: ["国产"],
  tag_links: [],
  score: 0,
  episode_count: 1,
  total_episodes: 1,
  episodes: [{ ep_num: 1, title: "示例视频", duration: 0, status: 1 }],
  counts: { collect: 0, comment: 0, hot: 1200, like: 0 },
  author: { id: 0, name: "示例作者", is_following: false, following: 0, like_count: 0 },
  interaction: { collected: false, liked: false },
  video_url: M3U8,
  is_finished: true,
  is_original: 1,
  video_type: 1,
  duration: 0,
});

const fixture = {
  protocol: "missav",
  calls: [] as string[],
  /* api_category 的完整入参：用来断言「分类页不该自己造排序」 */
  categoryArgs: [] as { cate: unknown; page: unknown; sort: unknown }[],
  /* api_feed 的完整入参：首页内容池 */
  feedArgs: [] as { page: unknown; pool: unknown }[],
  /* api_search 的完整入参：thePorny 真正的排序入口 */
  searchArgs: [] as { q: unknown; sort: unknown; cate: unknown; kind: unknown }[],
  page: 1,
};

const paged = (page: number) => ({
  items: page === 1 ? CARDS : [],
  pagination: { page, pages: page === 1 ? 2 : 1, size: page === 1 ? CARDS.length : 0, total: 0 },
});

Object.assign(window, {
  missavFixture: fixture,
  __TAURI_INTERNALS__: {
    invoke(cmd: string, args: Record<string, unknown> = {}) {
      fixture.calls.push(cmd);
      switch (cmd) {
        case "app_boot":
          return Promise.resolve({ user: null, logged_in: false, base: "https://missav123.com", strict_security: true });
        case "api_protocol":
          return Promise.resolve({ protocol: "missav", base: "https://missav123.com", categories: CATEGORIES });
        case "line_state":
          return Promise.resolve({ base: "https://missav123.com", default: "https://huangguoai.com", fixed: [] });
        case "playback_log_status":
          return Promise.resolve({ enabled: false, path: null, error: null });
        case "debug_log":
          return Promise.resolve();
        case "api_feed":
          fixture.feedArgs.push({ page: args.page, pool: args.pool });
          return Promise.resolve(paged(Number(args.page) || 1));
        case "api_category":
          fixture.categoryArgs.push({ cate: args.cate, page: args.page, sort: args.sort });
          /* 二级目录：`actresses` / `genres` 本身只是目录页，站点上 0 张视频卡，
             必须先返回条目让用户选。选中后 cate 变成 `<目录>/<条目>`。 */
          if (args.cate === "actresses" || args.cate === "genres") {
            return Promise.resolve({
              items: [],
              pagination: { page: 1, pages: 1, size: 0, total: 0 },
              directories: [
                { id: "dm289/%E6%B3%A2%E5%A4%9A%E9%87%8E%E7%B5%90%E8%A1%A3", name: "波多野結衣" },
                { id: "dm6681/%E5%A4%A7%E6%A7%BB%E3%81%B2%E3%81%B3%E3%81%8D", name: "大槻ひびき" },
              ],
            });
          }
          return Promise.resolve(paged(Number(args.page) || 1));
        case "api_video":
          return Promise.resolve(detail(String(args.id)));
        case "api_play":
          return Promise.reject("夹具不加载真实媒体");
        case "api_related":
          return Promise.resolve({ items: [] });
        case "api_search":
          fixture.searchArgs.push({ q: args.q, sort: args.sort, cate: args.cate, kind: args.kind });
          return Promise.resolve({ items: CARDS, keyword: String(args.q || ""), pagination: paged(1).pagination });
        default:
          return Promise.reject(`Unexpected IPC: ${cmd}`);
      }
    },
  },
});

/* 夹具用查询参数选页面：?view=home | category | feed | search
 * 另外渲染 store 的页面栈顶层（kind=channel），这样「点分类进频道页」才真的会跳。 */
function Fixture() {
  const view = new URLSearchParams(location.search).get("view") || "home";
  const { stack } = useStore();
  const top = stack[stack.length - 1];
  if (top?.kind === "channel") {
    return (
      <div style={{ position: "relative", width: 900, height: 700 }}>
        <ChannelPage cate={top.cate} name={top.name} onBack={() => {}} wide />
      </div>
    );
  }
  if (view === "category") return <Category wide active />;
  if (view === "search") {
    return (
      <div style={{ position: "relative", width: 900, height: 700 }}>
        <Search active wide />
      </div>
    );
  }
  if (view === "feed") {
    /* Feed 直接给固定 id：绕开 Home 的洗牌，便于断言字符串 id 贯通 */
    return (
      <div style={{ position: "relative", width: 900, height: 620 }}>
        <Feed videoIds={CARDS.map((c) => c.id)} startIndex={0} mode="home" active bottomInset={0} />
      </div>
    );
  }
  return <div style={{ position: "relative", width: 900, height: 620 }}><Home active bottomInset={0} /></div>;
}

createRoot(document.querySelector("#root")!).render(
  <AppProvider>
    <Fixture />
    <ToastHost />
  </AppProvider>,
);
