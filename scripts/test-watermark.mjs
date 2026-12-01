// 水印处理 L0 定向回归：headless Chromium（WebGL2，默认软件渲染 SwiftShader）+ Vite 开发服务器。
// 只用本地合成素材，拦截一切外部请求；不调用 Tauri IPC，不证明 Android WebView、真机性能或 NPU 行为。
// 用法：node scripts/test-watermark.mjs [--auto-only] [--output NEW_DIR]
//   浏览器：默认用 playwright-core 管理的 Chromium；可用环境变量 BROWSER_EXECUTABLE 指定可执行文件。
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: args } = parseArgs({ options: { output: { type: "string" }, "auto-only": { type: "boolean" }, help: { type: "boolean" } } });
if (args.help) {
  console.log("node scripts/test-watermark.mjs [--auto-only] [--output NEW_DIR]   (BROWSER_EXECUTABLE=/path/to/chromium optional)");
  process.exit(0);
}
const output = resolve(args.output || join(root, "test-results", "watermark", new Date().toISOString().replace(/[:.]/g, "-")));
await mkdir(output, { recursive: true });
const report = {
  started: new Date().toISOString(),
  environment: "Chromium + Vite fixture; synthetic local media; not Tauri/Android WebView; no NPU",
  checks: [], external: [], pageErrors: [],
};
let vite, browser;
try {
  vite = await createServer({ root, logLevel: "warn", server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.BROWSER_EXECUTABLE || undefined,
    // 无 GPU 的 CI/虚拟机上用 SwiftShader 提供 WebGL2；媒体自动播放无需手势
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--autoplay-policy=no-user-gesture-required"],
  });
  const page = await browser.newPage({ viewport: { width: 800, height: 640 }, userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36" });
  page.on("pageerror", (e) => report.pageErrors.push(e.message));
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url.startsWith("blob:") || url.startsWith("data:") || new URL(url).origin === new URL(origin).origin) return route.continue();
    report.external.push(url);
    return route.abort();
  });
  await page.goto(`${origin}tests/watermark-overlay.html`);
  await page.waitForFunction(() => !!window.wm && !!document.querySelector("[data-ready=watermark]"), null, { timeout: 60_000 });
  report.renderer = await page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    return gl ? String(gl.getParameter(gl.RENDERER)) : null;
  });

  const add = (list) => { report.checks.push(...list); for (const c of list) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.info === undefined ? "" : " " + JSON.stringify(c.info)}`); };
  if (!args["auto-only"]) {
    add(await page.evaluate(() => window.wm.unit()));
    add(await page.evaluate(() => window.wm.mountVideo()));
    const shot = async () => (await page.screenshot({ clip: { x: 0, y: 0, width: 640, height: 360 } })).toString("base64");
    add(await page.evaluate(([b]) => window.wm.compareScreenshot(b, "processed"), [await shot()]));
    add(await page.evaluate(() => window.wm.loseContextWhilePaused()));
    await page.waitForTimeout(200);
    add(await page.evaluate(([b]) => window.wm.compareScreenshot(b, "after_loss"), [await shot()]));
  }
  add(await page.evaluate(() => window.wm.autoMissing())); // Mocked IPC, synthetic video without audio.
  // A real module reload must retain opt-out, but never retain the rights acknowledgement.
  await page.reload();
  await page.waitForFunction(() => !!window.wm && !!document.querySelector("[data-ready=watermark]"));
  add([{name:"auto_reload_respects_explicit_off",ok:await page.locator('[aria-label="自动水印接入实验"]').getAttribute("aria-pressed")==="false"}]);
  await page.locator('[aria-label="自动水印接入实验"]').click();
  await page.getByRole("button", {name:"取消",exact:true}).click();
  await page.reload();
  await page.waitForFunction(() => !!window.wm && !!document.querySelector("[data-ready=watermark]"));
  add([{name:"auto_reload_on_still_requires_rights",ok:await page.locator('[data-auto-watermark-consent]').count()===1 && await page.locator('[aria-label="自动水印接入实验"]').getAttribute("aria-pressed")==="true"}]);
  const failed = report.checks.filter((c) => !c.ok).map((c) => c.name);
  assert.deepEqual(report.pageErrors, [], "page errors");
  assert.ok(report.checks.length >= (args["auto-only"] ? 13 : 20), `expected the check list, got ${report.checks.length}`);
  assert.deepEqual(failed, [], "failed checks");
  report.result = "passed";
} catch (e) {
  report.result = "failed";
  report.error = e instanceof Error ? e.message : String(e);
  process.exitCode = 1;
} finally {
  report.finished = new Date().toISOString();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
  console.log(`${report.result}: ${report.checks.filter((c) => c.ok).length}/${report.checks.length} checks · report ${join(output, "report.json")}`);
  if (report.error) console.error(report.error);
}
