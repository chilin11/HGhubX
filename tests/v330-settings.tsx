// v3.3.0 补充检查夹具：启动入口持久化 + 视频源表单最终校验。
// 只替换 Tauri IPC；line_validate 的模拟按 Rust validate_base 的实测结果返回（见 test-results/v330-followup/validate-harness.log），
// 真实规则另由宿主测试覆盖。不访问网络、不播放媒体。
import React from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useStore } from "../src/store";
import { ToastHost } from "../src/components/ui";
import Settings from "../src/pages/Settings";
import Sources from "../src/pages/Sources";
import "../src/index.css";

const fixture = { ready: false, calls: [] as { cmd: string; args: Record<string, unknown> }[] };
Object.assign(window, {
  v330Fixture: fixture,
  __TAURI_INTERNALS__: {
    invoke(cmd: string, args: Record<string, unknown> = {}) {
      fixture.calls.push({ cmd, args });
      if (cmd === "app_boot") return Promise.resolve({ user: null, logged_in: false, base: "https://huangguoai.com", strict_security: true });
      if (cmd === "line_state") return Promise.resolve({ base: "https://huangguoai.com", default: "https://huangguoai.com", fixed: [] });
      if (cmd === "line_validate") {
        const url = String(args.url);
        if (/\.home\.arpa(?::\d+)?\/?$/i.test(url)) return Promise.reject("禁止访问本机或内网主机名");
        return Promise.resolve(new URL(url).origin);
      }
      if (cmd === "line_probe") return Promise.resolve((args.urls as string[]).map((url) => ({ url, ok: true, ms: 120, status: 200 })));
      if (cmd === "line_set") return Promise.reject("fixture: line_set 不应在添加时被调用");
      return Promise.resolve(null);
    },
    transformCallback: () => 0,
  },
});

function TabProbe() {
  const { tab } = useStore();
  return <div data-testid="tab" style={{ position: "fixed", left: 4, bottom: 4, zIndex: 999, fontSize: 10, color: "#888" }}>tab={tab}</div>;
}

function Fixture() {
  const page = new URLSearchParams(location.search).get("page") || "settings";
  fixture.ready = true;
  return (
    <AppProvider>
      <div style={{ position: "relative", width: "100vw", height: "100vh", overflow: "hidden" }}>
        {page === "sources" ? <Sources onBack={() => {}} wide={false} /> : page === "settings" ? <Settings onBack={() => {}} wide={false} /> : null}
        <ToastHost />
      </div>
      <TabProbe />
    </AppProvider>
  );
}
createRoot(document.querySelector("#root")!).render(<React.StrictMode><Fixture /></React.StrictMode>);
