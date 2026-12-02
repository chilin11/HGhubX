/* id 类型回归夹具：黄果 AI 返回**数字** id，而 Tauri 命令 `api_play(id: String)` 是强类型的。
 *
 * 曾经的线上故障：类型注解写成 string，但运行时拿到的还是数字，invoke 直接报
 *   invalid args `id` for command `api_play`: invalid type: integer, expected a string
 * 界面上就是「invalid id / 加载失败」。这个夹具把「接口返回数字 → 传给命令的是字符串」
 * 这条链路钉死，以后谁再改回数字就会挂在这里。
 *
 * 同时记录 api_video / api_related / api_comments 的入参类型，覆盖所有改过签名的命令。
 */
import { createRoot } from "react-dom/client";
import { api } from "../src/api";
import "../src/index.css";

type Rec = { cmd: string; id: unknown; idType: string };
const calls: Rec[] = [];
const errors: string[] = [];

/* 服务端返回的数字 id（与真实 /api/videos 一致：id: 12） */
const NUMERIC_FEED = {
  items: [
    { id: 12, title: "神瞳觉醒 第一季", cover: "", tags: [], score: 8.6, episode_count: 12, total_episodes: 12, hot: 1, like_count: 0, collect_count: 0, comment_count: 0, is_finished: true, is_original: 1 },
    { id: 117, title: "第二部", cover: "", tags: [], score: 7, episode_count: 3, total_episodes: 3, hot: 2, like_count: 0, collect_count: 0, comment_count: 0, is_finished: true, is_original: 1 },
  ],
  pagination: { page: 1, pages: 3, size: 2, total: 2 },
};

/* 详情/播放同样用数字 id，并在 metadata 里带上原始 id 以便断言命令收到的是字符串 */
const NUMERIC_DETAIL = {
  id: 12, title: "神瞳觉醒 第一季", description: "", cover: "", tags: [], tag_links: [],
  score: 8.6, episode_count: 12, total_episodes: 12,
  episodes: [{ ep_num: 1, title: "第1集", duration: 207, status: 1 }],
  counts: { collect: 1, comment: 2, hot: 3, like: 4 },
  author: { id: 256977, name: "何为" },
  is_finished: true, is_original: 1,
};

const realInvoke = (_cmd: string, _args?: Record<string, unknown>) => Promise.reject("no tauri");

Object.assign(window, {
  idCoercion: { calls, errors, done: false },
  __TAURI_INTERNALS__: {
    invoke(cmd: string, args: Record<string, unknown> = {}) {
      switch (cmd) {
        case "app_boot":
          return Promise.resolve({ user: null, logged_in: false, base: "https://huangguoai.com", strict_security: true });
        case "api_protocol":
          return Promise.resolve({ protocol: "hg", base: "https://huangguoai.com", categories: [] });
        case "api_feed":
          return Promise.resolve(structuredClone(NUMERIC_FEED));
        case "api_video":
          calls.push({ cmd: "api_video", id: args.id, idType: typeof args.id });
          return Promise.resolve(structuredClone(NUMERIC_DETAIL));
        case "api_play":
          calls.push({ cmd: "api_play", id: args.id, idType: typeof args.id });
          // 真实接口：streams.main（数字 id 的详情也这样回）
          return Promise.resolve({
            id: 12, ep_num: Number(args.ep) || 1, duration: 207, title: "第1集",
            video_url: "", streams: { main: "https://env.example.invalid/a.m3u8" },
          });
        case "api_related":
          calls.push({ cmd: "api_related", id: args.id, idType: typeof args.id });
          return Promise.resolve({ items: [] });
        case "api_comments":
          calls.push({ cmd: "api_comments", id: args.id, idType: typeof args.id });
          return Promise.resolve({ ep: 1, items: [], pagination: { page: 1, pages: 0, size: 0, total: 0 } });
        case "debug_log":
          return Promise.resolve();
        default:
          return realInvoke(cmd, args);
      }
    },
  },
});

/* 走一遍真实前端调用链：feed → video → play → related → comments */
async function run() {
  try {
    const feed = await api.feed(1, 2);
    const first = feed.items[0];
    // 1) 列表条目必须是字符串 id（否则后续命令全被 serde 拒绝）
    if (typeof first.id !== "string") throw new Error(`feed item id 应为 string，实际 ${typeof first.id}`);

    const detail = await api.video(first.id);
    if (typeof detail.id !== "string") throw new Error("detail id 应为 string");

    const play = await api.play(first.id, 1);
    if (typeof play.id !== "string") throw new Error("play id 应为 string");

    await api.related(first.id);
    await api.comments(first.id, 1, 1, 20);

    // 2) 命令入参必须都是字符串
    for (const c of calls) {
      if (c.idType !== "string") throw new Error(`${c.cmd} 收到的 id 是 ${c.idType}：${String(c.id)}`);
    }
    if (!calls.length) throw new Error("没有记录到任何命令调用");
  } catch (e) {
    errors.push((e as Error).message);
  } finally {
    (window as unknown as { idCoercion: { done: boolean } }).idCoercion.done = true;
  }
}

createRoot(document.querySelector("#root")!).render(<div id="probe" />);
void run();
