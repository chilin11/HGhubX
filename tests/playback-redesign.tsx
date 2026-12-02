// 沉浸播放 Feed 重设计的本地预览夹具：只在测试页里生效，不改生产模块。
// - 媒体：页面内用 canvas + MediaRecorder 生成无音轨 webm（不会播放任何声音），
//   再把指向本地协议（hg.localhost / 127.0.0.1:17650）的 <video>/<img> 地址映射到 blob；
// - 接口：api.video / api.play / api.related 用固定数据（3 部剧，第 2 部 12 集，从第 3 集开始）。
import { createRoot } from "react-dom/client";
import Hls from "hls.js";
import Feed from "../src/components/Feed";
import { AppProvider, useStore } from "../src/store";
import { ToastHost } from "../src/components/ui";
import { api, LOCAL } from "../src/api";
import "../src/index.css";

const params = new URLSearchParams(location.search);
const results = { ready: false, errors: [] as string[], playCalls: 0, videoCalls: 0, lineSetCalls: [] as string[], lineChanged: 0, failSwitch: false };
/* mode=home：首页模式（顶部视频源下拉）；预置一个已保存的镜像源，line_state / line_set 用内存模拟 */
const homeMode = params.get("mode") === "home";
let fixtureBase = "https://huangguoai.com";
/* 可选参数（v3.3.0 检查用）：playfail=N 前 N 次取播放地址返回 503；detaildelay=ms 详情延迟返回；vdur=秒 测试片长 */
const playFail = Number(params.get("playfail") || 0);
const detailDelay = Number(params.get("detaildelay") || 0);
const videoSecs = Number(params.get("vdur") || 2.4);
Object.assign(window, { playbackRedesignFixture: results });
window.addEventListener("error", (e) => results.errors.push(e.message));

function drawFrame(ctx: CanvasRenderingContext2D, w: number, h: number, t: number) {
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, `hsl(${(200 + t * 40) % 360} 55% 42%)`);
  g.addColorStop(1, `hsl(${(320 + t * 40) % 360} 50% 22%)`);
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "rgba(255,255,255,.18)";
  ctx.beginPath(); ctx.arc(w / 2, h * .42, w * .28, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,.85)"; ctx.font = `bold ${Math.round(w / 9)}px sans-serif`; ctx.textAlign = "center";
  ctx.fillText("测试画面", w / 2, h * .44);
}

async function makeVideo(): Promise<string> {
  const c = document.createElement("canvas"); c.width = 360; c.height = 640;
  const ctx = c.getContext("2d")!;
  const stream = c.captureStream(24);
  const rec = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise<void>((r) => { rec.onstop = () => r(); });
  rec.start(200);
  const t0 = performance.now();
  await new Promise<void>((resolve) => {
    const tick = () => {
      const t = (performance.now() - t0) / 1000;
      drawFrame(ctx, c.width, c.height, t);
      if (t < videoSecs) requestAnimationFrame(tick); else resolve();
    };
    tick();
  });
  rec.stop(); await done;
  return URL.createObjectURL(new Blob(chunks, { type: "video/webm" }));
}

function makeCover(): string {
  const c = document.createElement("canvas"); c.width = 360; c.height = 640;
  drawFrame(c.getContext("2d")!, c.width, c.height, 1.5);
  return c.toDataURL("image/png");
}

async function main() {
  const [videoUrl, coverUrl] = [await makeVideo(), makeCover()];
  // 本地协议 → blob/data：只拦截测试页内的 <video>/<img> src 赋值
  const patchSrc = (proto: object, map: (v: string) => string) => {
    const desc = Object.getOwnPropertyDescriptor(proto, "src")!;
    Object.defineProperty(proto, "src", {
      configurable: true, get() { return desc.get!.call(this); }, set(v: string) { desc.set!.call(this, map(String(v))); },
    });
  };
  patchSrc(HTMLMediaElement.prototype, (v) => (v.startsWith(`${LOCAL}/hls`) ? videoUrl : v));
  patchSrc(HTMLImageElement.prototype, (v) => (v.startsWith(`${LOCAL}/img`) ? coverUrl : v));
  // React 用 setAttribute 写 <img src> / <video poster>
  const setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
    const v = String(value);
    if ((name === "src" || name === "poster") && v.startsWith(`${LOCAL}/img`)) return setAttr.call(this, name, coverUrl);
    if (name === "src" && v.startsWith(`${LOCAL}/hls`)) return setAttr.call(this, name, videoUrl);
    return setAttr.call(this, name, value);
  };
  (Hls as unknown as { isSupported: () => boolean }).isSupported = () => false;
  /* MediaRecorder 生成的 webm 没有时长（Infinity）；测试页里按录制长度补齐，模拟点播片源 */
  const durDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "duration")!;
  Object.defineProperty(HTMLMediaElement.prototype, "duration", {
    configurable: true,
    get() { const d = durDesc.get!.call(this) as number; return Number.isFinite(d) ? d : videoSecs; },
  });

  api.boot = async () => ({ user: null, logged_in: false, base: "https://fixture.invalid", strict_security: true });
  api.related = async () => ({ items: [] } as unknown as Awaited<ReturnType<typeof api.related>>);
  api.video = async (id: string) => { results.videoCalls++; if (detailDelay) await new Promise((r) => setTimeout(r, detailDelay)); return ({
    id, title: id === "992" ? "重设计验证：长标题短剧示例，第二行用于检查标题折行与遮挡" : `短剧 ${id}`,
    description: "测试简介", cover: "fixture-cover", tags: [], score: 8.6,
    episode_count: 12, total_episodes: 12,
    episodes: Array.from({ length: id === "992" ? 12 : 1 }, (_, i) => ({ ep_num: i + 1, title: `第${i + 1}集`, duration: 90, status: 1 })),
    counts: { like: 1200, collect: 356, comment: 48, hot: 0 },
    author: { id: 1, name: "Fixture" }, is_finished: true, is_original: 0,
  } as unknown as Awaited<ReturnType<typeof api.video>>); };
  api.play = async (id: string, ep: number) => {
    results.playCalls++;
    if (results.playCalls <= playFail) throw new Error("服务器暂时不可用（HTTP 503），可稍后重试或切换视频源");
    return playInfo(id, ep);
  };
  const playInfo = (id: string, ep: number) => ({ id, ep_num: ep, title: `${id}-${ep}`, duration: 90, video_url: `https://media.fixture.invalid/${id}/${ep}.m3u8` } as unknown as Awaited<ReturnType<typeof api.play>>);

  if (homeMode) {
    localStorage.setItem("hghub_app_v1", JSON.stringify({
      sources: [{ kind: "site", url: "https://mirror.fixture.example", note: "备用镜像", group: "", pinned: false, addedAt: 1 }],
      sourceChecks: { "https://huangguoai.com": { ok: true, ms: 180, status: 200, at: Date.now() } },
    }));
  }
  api.lineState = async () => ({ base: fixtureBase, default: "https://huangguoai.com", fixed: [] });
  api.lineSet = async (url: string) => {
    results.lineSetCalls.push(url);
    await new Promise((r) => setTimeout(r, 150));
    if (results.failSwitch) throw new Error("保存视频源失败：模拟写入错误");
    fixtureBase = url;
    return url;
  };
  window.addEventListener("hg:line-changed", () => { results.lineChanged++; });
  function StackProbe() {
    const { stack } = useStore();
    return <div data-testid="stack" style={{ display: "none" }}>{stack.map((p) => p.kind).join(",")}</div>;
  }

  createRoot(document.querySelector("#root")!).render(
    <AppProvider>
      <Feed videoIds={["991", "992", "993"]} startIndex={1} startEp={Number(params.get("ep") || 3)} mode={homeMode ? "home" : "context"} title="重设计验证"
        active bottomInset={Number(params.get("inset") || 0)} onBack={() => {}} />
      <ToastHost />
      <StackProbe />
    </AppProvider>,
  );
  results.ready = true;
}
void main().catch((e) => results.errors.push(String(e)));
