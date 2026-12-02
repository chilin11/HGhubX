// Fault injection is local only; real React pages + api.call, mocked Tauri IPC.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "api-loading", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
const report = { transport: "local browser fixture; Tauri IPC mocked", passed: [], external: [] };
let vite, browser, page;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  page = await browser.newPage({ viewport: { width: 1100, height: 1200 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = route.request().url();
    if (new URL(url).origin === new URL(origin).origin) return route.continue();
    report.external.push(url); return route.abort();
  });
  const complete = (cmd, key, result) => page.evaluate(args => window.apiLoadingFixture.complete(...args), [cmd, key, result]);
  const calls = () => page.evaluate(() => window.apiLoadingFixture.history);
  const visible = async locator => { await locator.waitFor({ state: "visible" }); };

  await page.goto(`${origin}tests/api-loading.html?page=home`);
  await page.waitForFunction(() => window.apiLoadingFixture.history.length === 1);
  await complete("api_feed", "", "404");
  await visible(page.getByText("首页加载失败", { exact: true }));
  await visible(page.getByText(/服务器请求失败（HTTP 404）/));
  assert.equal(await page.locator(".spinner").count(), 0, "Failed home must stop spinning");
  assert(!await page.locator("body").innerText().then(s => s.includes("<html>")), "Hide gateway HTML from UI");
  /* ── 两个出口都必须真的可点 ──
   *
   * 曾经的 bug：`切换视频源` 用 `-mt-10` 叠在 Empty 上方，而 Empty 自己有 `py-16`，
   * 它的内边距盒子盖住了按钮，`elementFromPoint` 命中的是 Empty 的 div，
   * 点击被吃掉（用户看到的就是「点了没反应」）。这里直接按命中测试断言。 */
  const hitTest = (name) => page.evaluate((label) => {
    const btn = [...document.querySelectorAll("button")]
      .find((b) => (b.textContent || "").trim() === label);
    if (!btn) return { found: false };
    const r = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      found: true,
      selfHit: !!hit && (hit === btn || btn.contains(hit)),
      hitter: hit ? hit.tagName + "." + (hit.className || "").toString().slice(0, 40) : null,
      box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    };
  }, name);

  for (const label of ["重试", "切换视频源"]) {
    const hit = await hitTest(label);
    assert(hit.found, `首页错误页必须有「${label}」按钮`);
    assert.equal(hit.selfHit, true,
      `「${label}」必须可点（命中测试被 ${hit.hitter} 挡住），box=${JSON.stringify(hit.box)}`);
  }
  report.passed.push("Home error: 重试 / 切换视频源 都可命中（不被 Empty 内边距遮挡）");

  /* 左上角视频源下拉在错误态下也必须还在、且可点 —— 用户反馈「没办法左上角换源」。 */
  const picker = page.getByRole("button", { name: /^视频源：/ });
  assert.equal(await picker.count(), 1, "首页错误页左上角必须有视频源下拉");
  await picker.scrollIntoViewIfNeeded();
  assert.equal(await picker.isVisible(), true, "视频源下拉必须可见");
  const pickerBox = await picker.boundingBox();
  assert(pickerBox && pickerBox.width > 0 && pickerBox.height > 0, "视频源下拉必须有可点面积");
  await picker.click({ timeout: 5000 });
  await visible(page.getByRole("listbox", { name: "选择视频源" }));
  report.passed.push("Home error: 左上角视频源下拉可见可点（展开出选择列表）");
  await page.keyboard.press("Escape");

  /* 重试期间错误页必须还在（标题变「正在重试…」），不能闪一下变 spinner ——
     那就是用户说的「重试一闪而过」。 */
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await page.waitForFunction(() => window.apiLoadingFixture.history.length === 2);
  await visible(page.getByText("正在重试…", { exact: true }));
  await visible(page.getByText(/服务器请求失败（HTTP 404）/));
  report.passed.push("Home error: 重试期间保留错误页并显示「正在重试…」（不再一闪而过）");

  await complete("api_feed", "", "empty");
  await visible(page.getByText("暂无视频", { exact: true }));
  assert.equal(await page.locator(".spinner").count(), 0);
  report.passed.push("Home: 404 ends loading, readable error, explicit retry, empty result");

  /* 再失败一次，验证「切换视频源」真的跳转到视频源管理页 */
  await page.goto(`${origin}tests/api-loading.html?page=home`);
  await page.waitForFunction(() => window.apiLoadingFixture.history.length === 1);
  await complete("api_feed", "", "404");
  await visible(page.getByText("首页加载失败", { exact: true }));
  await page.getByRole("button", { name: "切换视频源", exact: true }).click();
  await page.waitForFunction(() => window.apiLoadingFixture.stackKinds.includes("sources"), null, { timeout: 8000 });
  report.passed.push("Home error: 切换视频源 真的压入 sources 页面");

  await page.goto(`${origin}tests/api-loading.html`);
  await page.waitForFunction(() => window.apiLoadingFixture.ready);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal((await calls()).length, 0, "Hidden categories must not prefetch");
  await page.evaluate(() => window.apiLoadingFixture.setActive(true));
  await page.waitForFunction(() => window.apiLoadingFixture.history.length === 4);
  await complete("api_category", "ai-duanju", "item");
  await visible(page.getByText("已加载ai-duanju", { exact: true }));
  await visible(page.getByRole("region", { name: "AI成人漫剧", exact: true }).getByText("加载中…", { exact: true }));
  await complete("api_original_videos", "all", "empty");
  await visible(page.getByRole("region", { name: "原创", exact: true }).getByText("暂无内容", { exact: true }));
  await complete("api_post_category", "", "item");
  await visible(page.getByText("已加载api_post_category", { exact: true }));
  await complete("api_category", "ai-manju", "503");
  await page.getByRole("button", { name: "重试AI成人漫剧", exact: true }).click();
  await page.waitForFunction(() => window.apiLoadingFixture.history.length === 5);
  await complete("api_category", "ai-manju", "item");
  await visible(page.getByText("已加载ai-manju", { exact: true }));
  assert.equal((await calls()).filter(r => r.args.cate === "ai-duanju").length, 1, "Retry must only reload the failed channel");
  await page.evaluate(() => window.apiLoadingFixture.setActive(false));
  await page.evaluate(() => window.apiLoadingFixture.setActive(true));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal((await calls()).length, 5, "Revisiting must preserve previews without reloading all channels");
  report.passed.push("Category: defer hidden loading, show successful rows/posts before slow row, independent error/retry, preserve data on revisit");
  assert.deepEqual(errors, [], "No page errors");
  assert.deepEqual(report.external, [], "No upstream traffic");
  await page.screenshot({ path: join(output, "final.png"), fullPage: true });
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = String(error.stack || error);
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
  console.log(`Artifacts: ${output}`);
}
