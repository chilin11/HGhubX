import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import Home from "../src/pages/Home";
import Sources from "../src/pages/Sources";
import Category from "../src/pages/Category";
import { AppProvider, useStore } from "../src/store";
import "../src/index.css";

type Request = { cmd: string; args: Record<string, unknown>; resolve: (value: unknown) => void; reject: (error: string) => void };
const pending: Request[] = [];
const fixture = {
  history: [] as { cmd: string; args: Record<string, unknown> }[],
  debug: [] as string[],
  ready: false,
  stackKinds: [] as string[],
  setActive: (_active: boolean) => {},
  complete(cmd: string, key: string, result: "404" | "503" | "empty" | "item") {
    const index = pending.findIndex(r => r.cmd === cmd && (!key || r.args.cate === key));
    if (index < 0) throw new Error(`No pending request: ${cmd}/${key}`);
    const request = pending.splice(index, 1)[0];
    if (result === "404" || result === "503") {
      request.reject(`HTTP ${result} Gateway: <html><h1>nginx error</h1></html>`);
      return;
    }
    request.resolve({
      items: result === "empty" ? [] : [{
        id: 991, title: `已加载${key || cmd}`, cover: "", tags: [], score: 0, hot: 0,
        episode_count: 1, total_episodes: 1, is_finished: true, is_original: 0,
        like_count: 0, comment_count: 0, collect_count: 0,
      }],
      pagination: { page: 1, pages: 1, size: 8, total: result === "empty" ? 0 : 1 },
    });
  },
};

// Preserve the real api.call error formatting and React pages; replace only Tauri IPC.
Object.assign(window, {
  apiLoadingFixture: fixture,
  __TAURI_INTERNALS__: { invoke(cmd: string, args: Record<string, unknown> = {}) {
    if (cmd === "app_boot") return Promise.resolve({ user: null, logged_in: false, base: "https://fixture.invalid" });
    if (cmd === "debug_log") { fixture.debug.push(String(args.msg)); return Promise.resolve(); }
    if (cmd === "line_state") return Promise.resolve({ base: "https://fixture.invalid", default: "https://fixture.invalid", fixed: [] });
    if (cmd === "api_protocol") return Promise.resolve({ protocol: "hg", base: "https://fixture.invalid", categories: [] });
    if (cmd === "line_probe") return Promise.resolve([]);
    if (!["api_feed", "api_category", "api_original_videos", "api_post_category"].includes(cmd)) return Promise.reject(`Unexpected IPC: ${cmd}`);
    fixture.history.push({ cmd, args });
    return new Promise((resolve, reject) => pending.push({ cmd, args, resolve, reject }));
  } },
});

/* 页面栈：`切换视频源` 是 push({kind:"sources"})，必须真的能渲染出来才算通。
   （以前夹具只画 Home，点了什么也看不到，这类「点了没反应」就测不出来。） */
function StackTop({ onBack }: { onBack: () => void }) {
  const { stack } = useStore();
  const top = stack[stack.length - 1];
  if (!top) return null;
  if (top.kind === "sources") {
    return (
      <div style={{ position: "absolute", inset: 0, background: "#111" }}>
        <Sources onBack={onBack} wide />
      </div>
    );
  }
  return <div style={{ position: "absolute", inset: 0, background: "#111" }}>stack:{top.kind}</div>;
}

/* useStore 只能在 AppProvider 内部；Fixture 自己就是 Provider，所以拆成
   Fixture（Provider）→ FixtureBody（消费 store）。 */
function FixtureBody() {
  const [active, setActive] = useState(false);
  fixture.setActive = setActive;
  fixture.ready = true;
  const home = new URLSearchParams(location.search).get("page") === "home";
  const { pop, stack } = useStore();
  fixture.stackKinds = stack.map((p) => p.kind);
  return (
    <div style={{ position: "relative", width: 900, height: 1000 }}>
      {home ? <Home active bottomInset={0} /> : <Category wide active={active} />}
      <StackTop onBack={pop} />
    </div>
  );
}

function Fixture() {
  return <AppProvider><FixtureBody /></AppProvider>;
}
createRoot(document.querySelector("#root")!).render(<React.StrictMode><Fixture /></React.StrictMode>);
