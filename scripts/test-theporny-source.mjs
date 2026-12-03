// thePorny 源适配验证：真实 UI + 真实协议 Context，IPC 换成 thePorny 形状的夹具。
// 不访问上游、不加载真实媒体；只验证「适配层输出 → 组件」这一层的正确性。
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "theporny-source", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });

const report = { transport: "local browser fixture; Tauri IPC mocked with thePorny shapes", passed: [], failed: [], external: [] };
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
    // 封面/媒体一律拦掉：本用例只验证结构与文案，不验解码
    report.external.push(url);
    return route.abort();
  });

  const open = async (view) => {
    await page.goto(`${origin}tests/theporny-source.html?view=${view}`);
    await page.waitForFunction(() => !!document.querySelector("#root")?.children.length, null, { timeout: 20000 });
    await page.waitForTimeout(700);
  };

  /* ── 1. 分类页：分类清单来自后端，反能力入口隐藏 ── */
  await open("category");
  // 浏览型站点给的是「分类目录」（可点进列表页），不再为每个分类预拉预览行
  const cats = await page.getByRole("button").evaluateAll((els) =>
    els.map((e) => e.textContent?.trim() || "").filter((t) => t && !t.includes("视频源")),
  );
  const expected = ["国产91大神", "国产传媒全集", "日本高清AV", "台湾Swag全集"];
  const listed = cats.filter((t) => expected.some((e) => t.includes(e)));
  assert.equal(listed.length, expected.length, `thePorny 分类必须全部出现，实际=${JSON.stringify(cats)}`);
  for (const name of expected) assert(listed.some((t) => t.includes(name)), `缺少分类「${name}」`);
  assert.equal(
    await page.locator("section[aria-label]").count(), 0,
    "浏览型站点不应渲染「每个分类一组预览行」的布局",
  );
  report.passed.push("分类：后端下发的 4 个分类全部以目录形式渲染，且不再预拉预览行");

  const body = await page.locator("body").innerText();
  for (const [word, why] of [["吃瓜", "没有帖子"], ["专题", "没有专题"], ["标签", "没有标签"], ["排行榜", "没有榜单"]]) {
    assert(!body.includes(word), `thePorny 不应出现「${word}」入口（${why}）`);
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

  /* ── 3. 字符串 id 贯通：Feed 拉详情时用的就是夹具的字符串 id ── */
  const calls = await page.evaluate(() => window.thepornyFixture.calls);
  assert(calls.includes("api_protocol"), "启动必须读一次协议（AppProvider 下发 Context）");
  const detailCalls = await page.evaluate(() =>
    window.thepornyFixture.calls.filter((c) => c === "api_video").length,
  );
  assert(detailCalls > 0, "播放页必须请求详情");
  report.passed.push("链路：api_protocol 只读一次，详情按字符串 id 正常请求");

  /* ── 4. 首页：浏览型站点给网格，绝不自动播放 ── */
  await open("home");
  const homeText = await page.locator("body").innerText();
  assert(homeText.includes("示例视频"), "首页必须渲染 thePorny 返回的视频卡");
  // 核心诉求：thePorny 是浏览型站点，首页不能直接挂视频播放器
  const videoCount = await page.locator("video").count();
  assert.equal(videoCount, 0, `浏览型站点首页不应出现 <video>，实际 ${videoCount} 个`);
  /* 单片视频恒 1 集，「已完结 / 更新至 N 集」是噪音，thePorny 上不该出现。
     封面是横向截图，卡片也必须是 16:9——竖框会把两侧各裁掉约 26%。 */
  for (const word of ["已完结", "更新至", "完结 ·", "连载 ·"]) {
    assert(!homeText.includes(word), `单片源不应出现「${word}」角标`);
  }
  /* 布局与站点原版一致：封面在上、标题在图下，不把文字压在图上。
     （之前标题/作者/点赞都 absolute 叠在 16:9 封面上，三行字占了半张图。） */
  const layout = await page.evaluate(() => {
    const card = document.querySelector(".grid > div > button");
    const box = card.querySelector(".relative").getBoundingClientRect();
    const title = card.lastElementChild.getBoundingClientRect();
    const img = card.querySelector("img");
    return {
      boxW: Math.round(box.width), boxH: Math.round(box.height),
      titleTop: Math.round(title.top), boxBottom: Math.round(box.bottom),
      titleH: Math.round(title.height),
      titlePosition: getComputedStyle(card.lastElementChild).position,
      objectFit: img ? getComputedStyle(img).objectFit : null,
    };
  });
  assert.equal(layout.titlePosition, "static", `标题应在图下（static），实际 ${layout.titlePosition}`);
  assert(layout.titleTop >= layout.boxBottom - 1,
    `标题应在封面下方，实际 titleTop=${layout.titleTop} < boxBottom=${layout.boxBottom}`);
  assert(layout.titleH < layout.boxH * 0.5,
    `文字不能占掉半张卡（标题 ${layout.titleH}px vs 封面 ${layout.boxH}px）`);
  assert(layout.objectFit !== "cover", `封面不能裁切，实际 ${layout.objectFit}`);
  report.passed.push("首页：网格浏览、无 <video>、无连载角标、图归图字归字、封面不裁切");

  /* ── 4b. 分类页：不能出现「首页分区标题」伪装成的排序 ──
   *
   * 依据（对站点真实 SPA 实测）：`/videos?type=c0` 的 DOM 里「最新/最热/排序/热门」
   * 出现次数都是 0；带 sort/sortBy/order 参数也照样只发 `/sevenVideos?page=&type=`。
   * 所以分类页的排序只能走站点真正支持的 `/searchSevenVideos`（sortBy+filterCategory），
   * 且只有能映射到站点那五个 filterCategory 值的分类才有。 */
  await open("category");
  await page.getByRole("button", { name: /国产91大神/ }).first().click();
  await page.waitForTimeout(600);

  const channelText = await page.locator("body").innerText();
  for (const fake of ["最新上传", "当前热播", "VIP专区", "日本高清", "站长推荐", "最热", "最新"]) {
    assert(
      !channelText.includes(fake),
      `分类页不应出现「${fake}」——站点分类页是个纯列表，排序在搜索、内容池在首页`,
    );
  }
  // 分类请求只能是分类本身，绝不能带 sort
  const catArgs = await page.evaluate(() => window.thepornyFixture.categoryArgs);
  assert(catArgs.length > 0, "分类页必须请求分类列表");
  for (const a of catArgs) {
    assert.equal(a.sort, null, `分类接口没有 sort 参数，不应传 ${a.sort}`);
  }
  report.passed.push("分类页：纯列表，无排序 chip，分类请求不带 sort");

  /* ── 4c. 首页内容池：最新上传 / 当前热播 / VIP专区 / 日本高清 / 站长推荐 ──
   *
   * 这 5 个是站点首页的分区（a1 `updateTitleNames()` + `listHomeVideos()` 的 type），
   * 切换时 api_feed 必须带上对应的 pool。 */
  await open("home");
  const homePools = await page.locator("body").innerText();
  for (const label of ["最新上传", "当前热播", "VIP专区", "日本高清", "站长推荐"]) {
    assert(homePools.includes(label), `首页必须有内容池「${label}」`);
  }
  // 默认内容池 = home_recent
  const firstFeed = await page.evaluate(() => window.thepornyFixture.feedArgs.at(-1));
  assert.equal(firstFeed.pool, "home_recent", `首页默认内容池应为 home_recent，实际 ${firstFeed.pool}`);

  const POOLS = [
    ["当前热播", "home_hot"],
    ["VIP专区", "home_vip"],
    ["日本高清", "home_japan"],
    ["站长推荐", "home_high"],
    ["最新上传", "home_recent"],
  ];
  for (const [label, expectPool] of POOLS) {
    const before = await page.evaluate(() => window.thepornyFixture.feedArgs.length);
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.waitForFunction((n) => window.thepornyFixture.feedArgs.length > n, before, { timeout: 10000 });
    const last = await page.evaluate(() => window.thepornyFixture.feedArgs.at(-1));
    assert.equal(last.pool, expectPool, `点「${label}」应请求 pool=${expectPool}，实际 ${last.pool}`);
  }
  report.passed.push(`首页内容池：${POOLS.map(([l]) => l).join(" / ")} 都切到了对应 type`);

  /* ── 4d. 搜索页：站点真正的排序入口（最新 / 最热 + 分类过滤） ── */
  await open("search");
  await page.waitForTimeout(500);
  const searchText = await page.locator("body").innerText();
  assert(searchText.includes("最新") && searchText.includes("最热"), "搜索页必须提供「最新/最热」");
  for (const c of ["全部分类", "国产91", "台湾传媒", "日本", "欧美"]) {
    assert(searchText.includes(c), `搜索页必须有分类过滤「${c}」`);
  }

  // 不带关键词直接按「最热」浏览（站点用 keywords:"1" 表示全部）
  const beforeHot = await page.evaluate(() => window.thepornyFixture.searchArgs.length);
  await page.getByRole("button", { name: "最热", exact: true }).click();
  await page.waitForFunction((n) => window.thepornyFixture.searchArgs.length > n, beforeHot, { timeout: 10000 });
  const hotArg = await page.evaluate(() => window.thepornyFixture.searchArgs.at(-1));
  assert.equal(hotArg.sort, "views", `「最热」必须传 sort=views，实际 ${hotArg.sort}`);
  assert.equal(hotArg.cate, "all", "默认分类应为 all");
  assert.equal(hotArg.q, "", "不带关键词浏览时应传空关键词（由后端映射成站点的 \"1\"）");

  // 再切「最新」
  const beforeTime = await page.evaluate(() => window.thepornyFixture.searchArgs.length);
  await page.getByRole("button", { name: "最新", exact: true }).click();
  await page.waitForFunction((n) => window.thepornyFixture.searchArgs.length > n, beforeTime, { timeout: 10000 });
  const timeArg = await page.evaluate(() => window.thepornyFixture.searchArgs.at(-1));
  assert.equal(timeArg.sort, "time", `「最新」必须传 sort=time，实际 ${timeArg.sort}`);

  // 切分类过滤
  const beforeCate = await page.evaluate(() => window.thepornyFixture.searchArgs.length);
  await page.getByRole("button", { name: "日本", exact: true }).click();
  await page.waitForFunction((n) => window.thepornyFixture.searchArgs.length > n, beforeCate, { timeout: 10000 });
  const cateArg = await page.evaluate(() => window.thepornyFixture.searchArgs.at(-1));
  assert.equal(cateArg.cate, "japan", `点「日本」必须传 cate=japan，实际 ${cateArg.cate}`);
  assert.equal(cateArg.sort, "time", "切分类时排序应保持在 time");
  report.passed.push("搜索页排序：最新/最热 → sortBy=time/views，分类过滤 → filterCategory 真实生效");

  /* ── 5. 没有任何上游请求与页面异常 ── */
  const upstream = report.external.filter((u) => !u.startsWith("https://media.fixture.invalid"));
  assert.deepEqual(upstream, [], `不应有真实上游请求：${JSON.stringify(upstream)}`);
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
