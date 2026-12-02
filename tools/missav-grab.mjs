// 抓一份 missav123 的真实页面，供离线解析测试使用。
//
// 站点被 Cloudflare 按 TLS 指纹拦截（curl / reqwest 全部 403），所以必须用真实
// 浏览器引擎。这个脚本是 Rust 侧 missav_http 的手工对照工具：抓下来的快照用来
// 校验 missav::parse_list / parse_detail 的断言。
//
//   node tools/missav-grab.mjs                      # 抓分类页 → testdata/missav-live.html
//   node tools/missav-grab.mjs --what detail --id siro-5778
//   node tools/missav-grab.mjs --out /tmp/x.html --what search --q 巨乳
import { chromium } from "playwright-core";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const what = arg("what", "category");
const out = arg("out", join(root, "src-tauri/testdata/missav-live.html"));

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.BROWSER_EXECUTABLE || undefined,
  args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
});
const ctx = await browser.newContext({
  locale: "zh-CN",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
});
await ctx.addInitScript(() => {
  Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  window.chrome = { runtime: {} };
});
const page = await ctx.newPage();
// 先过 CF 挑战拿 cookie
await page.goto("https://missav123.com/cn/", { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(5000);

const grab = (path) =>
  page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: "include" });
    return await r.text();
  }, path);

let path;
if (what === "detail") {
  path = `/cn/${arg("id", "siro-5778")}`;
} else if (what === "search") {
  path = `/cn/search/${encodeURIComponent(arg("q", "SIRO"))}?page=1`;
} else {
  const home = await grab("/cn/");
  const m = home.match(/\/dm\d+\/[a-z]{2}\/release(?:"|\/)/);
  if (!m) throw new Error("首页里找不到分类路径，站点结构可能变了");
  const base = m[0].replace(/"$/, "").replace(/\/$/, "");
  path = `${base}?page=${arg("page", "1")}`;
}

const html = await grab(path);
await mkdir(dirname(out), { recursive: true });
await writeFile(out, html);
console.log(`已抓 ${path} → ${out}（${html.length} 字节）`);
await browser.close();
