// 视频源下拉：能否列出两个内置源、点选后是否真的切过去、切完 UI 是否换成对应形态。
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "source-switch", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
const report = { transport: "local browser fixture; line_state/line_set mocked", passed: [], external: [] };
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

  await page.goto(`${origin}tests/source-switch.html?view=home`);
  const pickerBtn = page.locator("[data-source-picker] > button").first();
  await pickerBtn.waitFor({ state: "visible", timeout: 20000 });
  await page.waitForTimeout(400);

  /* 1. 展开下拉：两个内置源都在 */
  await pickerBtn.click();
  const listbox = page.getByRole("listbox", { name: "选择视频源" });
  await listbox.waitFor({ state: "visible" });
  const options = await listbox.getByRole("option").evaluateAll((els) => els.map((e) => e.textContent || ""));
  assert(options.some((t) => t.includes("主站")), `下拉应含「主站」，实际：${JSON.stringify(options)}`);
  assert(options.some((t) => t.includes("thePorny")), `下拉应含「thePorny」，实际：${JSON.stringify(options)}`);
  assert(options.length >= 2, `下拉至少两个源，实际 ${options.length}`);
  report.passed.push(`下拉列出 ${options.length} 个源：主站 + thePorny`);

  /* 2. 切到 thePorny：确认框 → 落实 */
  await listbox.getByRole("option", { name: /thePorny/ }).click();
  const confirm = page.getByText(/切换到\s*thePorny/);
  await confirm.waitFor({ state: "visible" });
  await page.getByRole("button", { name: "切换", exact: true }).click();
  await page.waitForFunction(() => window.sourceSwitchFixture.currentBase === "https://theporny.com", null, { timeout: 15000 });
  const setArg = await page.evaluate(() => window.sourceSwitchFixture.calls.find((c) => c.cmd === "line_set")?.args.url);
  assert.equal(setArg, "https://theporny.com", "line_set 必须收到规整后的地址");
  report.passed.push("点选 thePorny → 确认框 → line_set(https://theporny.com)");

  /* 3. 切完首页变成网格浏览（不再挂 <video>） */
  await page.waitForFunction(() => document.querySelectorAll("video").length === 0, null, { timeout: 15000 });
  const bodyTp = await page.locator("body").innerText();
  assert(bodyTp.includes("单片"), `切源后首页应显示 thePorny 的条目，实际：${bodyTp.slice(0, 120)}`);
  report.passed.push("切到 thePorny 后首页变网格，且无 <video>（不自动播放）");

  /* 4. 切回主站：又变回沉浸播放形态 */
  await page.locator("[data-source-picker] > button").first().click();
  await page.getByRole("listbox", { name: "选择视频源" }).getByRole("option", { name: /主站/ }).click();
  await page.getByRole("button", { name: "切换", exact: true }).click();
  await page.waitForFunction(() => window.sourceSwitchFixture.currentBase === "https://huangguoai.com", null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll("video").length > 0, null, { timeout: 15000 });
  report.passed.push("切回主站后恢复短剧形态（出现播放器）");

  /* 5. 协议按切源重读 */
  const protocolCalls = await page.evaluate(() => window.sourceSwitchFixture.calls.filter((c) => c.cmd === "api_protocol").length);
  assert(protocolCalls >= 2, `切源后必须重读协议，实际 ${protocolCalls} 次`);
  report.passed.push(`api_protocol 切源后重读（共 ${protocolCalls} 次）`);

  assert.deepEqual(pageErrors, [], `不应有页面异常：${JSON.stringify(pageErrors)}`);
  const upstream = report.external.filter((u) => !u.startsWith("https://media.fixture.invalid"));
  assert.deepEqual(upstream, [], `不应有真实上游请求：${JSON.stringify(upstream)}`);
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
