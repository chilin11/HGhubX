// id 类型回归：服务端给数字 id 时，前端传给 Tauri 命令的必须是字符串。
// 不访问上游、不加载媒体，只验证 api.ts 的边界归一化。
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "id-coercion", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });

const report = { transport: "local browser fixture; Tauri IPC mocked with numeric ids", passed: [], external: [] };
let vite, browser, page;

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];

  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (new URL(url).origin === new URL(origin).origin) return route.continue();
    report.external.push(url);
    return route.abort();
  });

  await page.goto(`${origin}tests/id-coercion.html`);
  await page.waitForFunction(() => window.idCoercion?.done === true, null, { timeout: 20000 });

  const { calls, errors } = await page.evaluate(() => ({ calls: window.idCoercion.calls, errors: window.idCoercion.errors }));
  assert.deepEqual(errors, [], `夹具内断言失败：${JSON.stringify(errors)}`);
  assert(calls.length >= 4, `应记录到 video/play/related/comments，实际 ${calls.length}`);

  // 每个命令的 id 都必须是字符串
  for (const c of calls) {
    assert.equal(c.idType, "string", `${c.cmd} 的 id 必须是 string，实际 ${c.idType}`);
  }
  report.passed.push(`全部命令入参为字符串（${calls.map((c) => c.cmd).join(" / ")}）`);

  // 且值要保真：数字 12 → "12"，不能变空串
  const ids = new Set(calls.map((c) => String(c.id)));
  assert.deepEqual([...ids], ["12"], `id 值必须保真为 "12"，实际 ${JSON.stringify([...ids])}`);
  report.passed.push("id 值保真（12 → \"12\"）");

  assert.deepEqual(pageErrors, [], `不应有页面异常：${JSON.stringify(pageErrors)}`);
  const upstream = report.external.filter((u) => !u.startsWith("https://env.example.invalid"));
  assert.deepEqual(upstream, [], `不应有真实上游请求：${JSON.stringify(upstream)}`);
  report.passed.push("无上游流量、无页面异常");

  await page.screenshot({ path: join(output, "final.png"), fullPage: true });
  report.ok = true;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.ok = false;
  report.error = String(error.stack || error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await vite?.close().catch(() => {});
}
