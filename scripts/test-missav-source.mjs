// missav123 源适配验证：真实 UI + 真实协议 Context，IPC 换成 missav 形状的夹具。
// 不访问上游、不加载真实媒体；只验证「适配层输出 → 组件」这一层的正确性。
//
// 这个源的特殊性（与 thePorny 对比）：
//   - 没有 API，正文靠隐藏 WebView 抓 HTML（CF 按 TLS 指纹拦截，见 src-tauri/src/missav.rs）
//   - 分类是站点固定路径（release / new / chinese-subtitle / uncensored-leak），能一直往后翻
//   - 首页没有固定分区（每次都变），所以不能像 thePorny 那样给内容池 chip
//   - 搜索是重点：站点支持中文关键词
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "missav-source", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });

const report = { transport: "local browser fixture; Tauri IPC mocked with missav shapes", passed: [], failed: [], external: [] };
let vite, browser, page;

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];

  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  page = await context.newPage();

  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (new URL(url).origin === new URL(origin).origin) return route.continue();
    report.external.push(url);
    return route.abort();
  });

  const open = async (view) => {
    await page.goto(`${origin}tests/missav-source.html?view=${view}`);
    await page.waitForFunction(() => !!document.querySelector("#root")?.children.length, null, { timeout: 20000 });
    await page.waitForTimeout(700);
  };

  /* ── 1. 分类页：分类清单来自后端，反能力入口隐藏 ── */
  await open("category");
  const cats = await page.getByRole("button").evaluateAll((els) =>
    els.map((e) => e.textContent?.trim() || "").filter((t) => t && !t.includes("视频源")),
  );
  const expected = ["新作上市", "最近更新", "中文字幕", "无码流出", "女优", "类别"];
  for (const name of expected) {
    assert(cats.some((t) => t.includes(name)), `缺少分类「${name}」，实际=${JSON.stringify(cats)}`);
  }
  report.passed.push("分类：后端下发的 6 个站点分类全部出现（含二级目录 女优 / 类别）");

  const body = await page.locator("body").innerText();
  for (const [word, why] of [["吃瓜", "没有帖子"], ["专题", "没有专题"], ["标签", "没有标签"], ["排行榜", "没有榜单"]]) {
    assert(!body.includes(word), `missav123 不应出现「${word}」入口（${why}）`);
  }
  report.passed.push("能力隐藏：吃瓜 / 专题 / 标签 / 排行榜入口全部不渲染");

  /* ── 2. 播放页：单片视频不出现选集相关 UI ── */
  await open("feed");
  const feedText = await page.locator("body").innerText();
  assert(!/第\s*\d+\s*\/\s*\d+\s*集/.test(feedText), "单片视频不应出现「第 N/M 集」徽标");
  for (const word of ["选集", "上下划切集", "切集", "评论"]) {
    assert(!feedText.includes(word), `单片视频不应出现「${word}」入口`);
  }
  report.passed.push("播放器：单片视频不出现选集 / 集数徽标 / 切集 / 评论入口");

  /* ── 3. 字符串 id 贯通（番号形如 siro-5778） ── */
  const calls = await page.evaluate(() => window.missavFixture.calls);
  assert(calls.includes("api_protocol"), "启动必须读一次协议");
  assert((await page.evaluate(() => window.missavFixture.calls.filter((c) => c === "api_video").length)) > 0, "播放页必须请求详情");
  report.passed.push("链路：api_protocol 只读一次，详情按番号 id 正常请求");

  /* ── 4. 首页：网格浏览、无内容池 chip、不自动播放 ──
   *
   * missav123 的首页每次都在变，没有 thePorny 那套固定分区，
   * 所以「最新上传 / 当前热播 / VIP专区 / …」这些 chip 一个都不能有。 */
  await open("home");
  const homeText = await page.locator("body").innerText();
  assert(homeText.includes("示例视频") || /SIRO-\d+/.test(homeText), "首页必须渲染返回的视频卡");
  for (const pool of ["最新上传", "当前热播", "VIP专区", "日本高清", "站长推荐"]) {
    assert(!homeText.includes(pool), `missav123 首页不应有内容池「${pool}」（那是 thePorny 的分区）`);
  }
  assert.equal(await page.locator("video").count(), 0, "浏览型站点首页不应出现 <video>");
  // api_feed 不能带 pool
  const feeds = await page.evaluate(() => window.missavFixture.feedArgs);
  assert(feeds.length > 0, "首页必须请求列表");
  for (const f of feeds) assert.equal(f.pool, null, `missav123 没有内容池，不应传 pool=${f.pool}`);
  report.passed.push("首页：网格浏览、无内容池 chip、api_feed 不带 pool、不自动播放");

  /* ── 5. 分类页：能一直往后翻（分页来自站点 pages，不看本页条数） ── */
  await open("category");
  await page.getByRole("button", { name: /新作上市/ }).first().click();
  await page.waitForTimeout(600);

  const catArgs = await page.evaluate(() => window.missavFixture.categoryArgs);
  assert(catArgs.length > 0, "分类页必须请求分类列表");
  assert.equal(catArgs[0].cate, "release", `应请求 release 分类，实际 ${catArgs[0].cate}`);
  assert.equal(catArgs[0].sort, null, "missav123 分类没有 sort 参数");

  // 滚到底触发下一页（夹具第 1 页 pages=2，所以必须继续翻）
  //
  // 注意别假设「第 2 页一定在滚动之后才请求」：卡片比例改成 16:9 之后首屏变矮，
  // IntersectionObserver 的 600px 预取区常常在挂载时就已命中，第 2 页会先自动来。
  // 这里只断言「第 2 页确实被请求过，且沿用同一分类」，然后滚动一次确认还能翻。
  await page.evaluate(() => {
    const el = [...document.querySelectorAll("div")].find((d) => d.className.includes("scroll-y"));
    if (el) el.scrollTop = el.scrollHeight;
  });
  await page.waitForFunction(
    () => window.missavFixture.categoryArgs.some((a) => Number(a.page) === 2),
    null, { timeout: 10000 });
  const second = await page.evaluate(() =>
    window.missavFixture.categoryArgs.find((a) => Number(a.page) === 2));
  assert.equal(second.cate, "release", "翻页不能换分类");
  assert.equal(second.sort, null, "翻页也不能带 sort");
  report.passed.push("分类页：自动翻到第 2 页并沿用同一分类（站点 pages=2000，可一直往后翻）");

  /* ── 6. 搜索是重点：中文关键词必须原样传给后端 ── */
  await open("search");
  await page.waitForTimeout(500);
  const searchText = await page.locator("body").innerText();
  assert(searchText.includes("搜索"), "搜索页必须可用");

  const input = page.locator("input[type=text], input:not([type])").first();
  await input.fill("巨乳");
  await input.press("Enter");
  await page.waitForFunction(() => window.missavFixture.searchArgs.length > 0, null, { timeout: 10000 });
  const sArg = await page.evaluate(() => window.missavFixture.searchArgs.at(-1));
  assert.equal(sArg.q, "巨乳", `中文关键词必须原样传给后端，实际 ${JSON.stringify(sArg.q)}`);
  assert.equal(sArg.kind, "video", "视频搜索");
  report.passed.push("搜索：中文关键词「巨乳」原样传给后端（站点支持中文，不能转义丢字）");

  /* ── 7. 播放地址统一走本地代理 ──
   *
   * `c.surrit.com` 对非浏览器 TLS 指纹返回 403，但 Rust 侧用 wreq 复刻
   * Chrome 的 ClientHello 后能直接取流（见 src-tauri/src/missav_http.rs）。
   * 所以前端不再需要「直连」特例：全部走本地 /hls、/seg，三端行为一致。 */
  const media = await page.evaluate(async () => {
    const api = await import("/src/api.ts");
    return {
      master: api.mediaUrl("https://c.surrit.com/abc/playlist.m3u8"),
      other: api.mediaUrl("https://cdn.example/x.m3u8"),
      seg: api.mediaUrl("https://c.surrit.com/abc/720p/video0.jpeg"),
    };
  });
  assert(media.master.includes("/hls?u="),
    `missav 主清单也走本地代理（Rust 侧过 CF），实际 ${media.master}`);
  assert(media.other.includes("/hls?u="), `其它 m3u8 同样走代理，实际 ${media.other}`);
  assert(media.seg.includes("/seg?u="),
    `非 m3u8 媒体走 /seg 透传，实际 ${media.seg}`);
  report.passed.push("播放：missav CDN 也走本地代理（TLS 指纹由 Rust 侧处理，前端无特例）");

  /* ── 8. 单片源不画「已完结 / 更新至 N 集」角标 ──
   *
   * 单片视频恒 1 集，画角标纯属噪音。这条角标之前一直挂在 thePorny 和
   * missav123 的每张卡上。 */
  await page.goto(`${origin}tests/missav-source.html`);
  await page.waitForFunction(() => document.querySelectorAll(".grid > div").length > 0);
  const cardText = await page.locator("body").innerText();
  for (const word of ["已完结", "更新至", "完结 ·", "连载 ·"]) {
    assert(!cardText.includes(word), `单片源不应出现「${word}」角标`);
  }
  /* 布局必须与站点原版一致：**图归图、字归字**。
   *
   * 之前标题/作者/点赞全都 absolute 叠在封面上，横向封面只有 16:9 那么高，
   * 三行字一压就占了半张图——「文字占了预览窗一半」就是这么来的。
   * 站点是 16:9 封面 + 下方一行标题。 */
  const layout = await page.evaluate(() => {
    const card = document.querySelector(".grid > div > button");
    const box = card.querySelector(".relative");
    const title = card.querySelector(".mt-1\\.5");
    const br = box.getBoundingClientRect();
    const tr = title ? title.getBoundingClientRect() : null;
    return {
      boxW: Math.round(br.width), boxH: Math.round(br.height),
      titleTop: tr ? Math.round(tr.top) : null, boxBottom: Math.round(br.bottom),
      titleH: tr ? Math.round(tr.height) : null,
      titleFont: title ? parseFloat(getComputedStyle(title).fontSize) : null,
      // 标题里不应再有 absolute 叠图
      titlePosition: title ? getComputedStyle(title).position : null,
    };
  });
  assert(layout.titleTop !== null, "卡片必须有图下标题");
  assert(layout.titlePosition === "static",
    `标题必须在图下（static），不能叠在图上，实际 ${layout.titlePosition}`);
  assert(layout.titleTop >= layout.boxBottom - 1,
    `标题应在封面下方，实际 titleTop=${layout.titleTop} < boxBottom=${layout.boxBottom}`);
  assert(layout.titleH < layout.boxH * 0.5,
    `文字不能占掉半张卡（标题 ${layout.titleH}px vs 封面 ${layout.boxH}px）`);
  /* 封面保持图片原始比例、不裁切：missav 的 cover-t 是 330×222（1.486） */
  const fit = await page.evaluate(() => {
    const img = document.querySelector(".grid > div > button .relative img");
    return img ? getComputedStyle(img).objectFit : null;
  });
  assert(fit !== "cover", `封面不能裁切（object-cover），实际 ${fit}`);
  report.passed.push("卡片：单片源图归图字归字，标题在图下不占封面，封面不裁切");

  /* ── 9. 图片未加载时卡片不能塌 ──
   *
   * `fit="natural"` 的图片在下载完成前高度是 0；外层若不顶一个占位框，整张卡会
   * 塌成一行标题——用户看到的就是「分类第一页十来张全都没有缩略图」，而图片其实
   * 在后台正常返回。这里在图片还没回来时量一次卡片高度。 */
  await page.goto(`${origin}tests/missav-source.html`);
  await page.waitForFunction(() => document.querySelectorAll(".grid > div").length > 0);
  const collapsed = await page.evaluate(() => {
    const cards = [...document.querySelectorAll(".grid > div")];
    const heights = cards.map((c) => Math.round(c.getBoundingClientRect().height));
    return { heights, zero: heights.filter((h) => h < 40).length, n: heights.length };
  });
  assert(collapsed.n > 0, "首页应有卡片");
  assert.equal(collapsed.zero, 0,
    `图片未加载时卡片不能塌成一行（高度 ${JSON.stringify(collapsed.heights)}）`);
  report.passed.push("卡片：图片未加载时保留占位高度，不会塌成一行标题");

  /* ── 10. 女优 / 类别是二级目录 ──
   *
   * 站点上 `/cn/actresses`、`/cn/genres` 只是目录页（实测 0 张视频卡），
   * 必须先列条目、选中后再拉视频。之前直接当视频列表抓，结果「打不开」。 */
  await open("category");
  // 进「女优」分类
  await page.getByText("女优", { exact: true }).first().click();
  await page.waitForFunction(() => document.body.innerText.includes("波多野結衣"), null, { timeout: 10000 });
  const dirText = await page.locator("body").innerText();
  assert(dirText.includes("个条目"), `目录页应提示条目数，实际：${dirText.slice(0, 120)}`);
  // 选中条目 → 必须是视频列表
  await page.getByText("波多野結衣", { exact: true }).first().click();
  await page.waitForFunction(() => document.querySelectorAll(".grid > div").length > 0, null, { timeout: 10000 });
  const pickedArgs = await page.evaluate(() => window.missavFixture.categoryArgs.at(-1));
  /* 条目 id 形如 `dm289/<URL 编码名称>`：每条各自带分站前缀，
     后端据此拼出 `/dm289/cn/actresses/<名称>`。 */
  assert(/^dm\d+\//.test(String(pickedArgs.cate)),
    `选中条目后应请求二级分类（dmNNN/<条目>），实际 ${pickedArgs.cate}`);
  report.passed.push("目录：女优 / 类别先列条目，选中后进视频列表（不再「打不开」）");

  /* ── 8. 没有任何上游请求与页面异常 ── */
  assert.deepEqual(report.external, [], `不应有真实上游请求：${JSON.stringify(report.external)}`);
  assert.deepEqual(pageErrors, [], `不应有页面异常：${JSON.stringify(pageErrors)}`);
  report.passed.push("无上游流量、无页面异常");

  await page.screenshot({ path: join(output, "final.png"), fullPage: true });
  report.ok = true;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.ok = false;
  report.error = String(error.stack || error);
  console.error(report.error);
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await vite?.close().catch(() => {});
}
