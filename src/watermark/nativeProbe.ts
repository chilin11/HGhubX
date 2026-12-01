import { invoke } from "@tauri-apps/api/core";
import { platform } from "../api";
import type { NpuReason } from "./types";

/* NPU 能力探测的前端一侧（设计 §8.3 第 0 步）。
 * 这里只做一件可证伪的事：问原生插件 hgvideo 是否存在并让它自报。
 * 插件不存在时如实返回 native_plugin_missing，绝不推断“可能可用”。
 * 即使插件将来报告 usable=true，WebView 着色器路径（L0）也不会把帧送进 NPU，
 * NPU 只能在原生播放路径（L1/L2）上使用。 */

export type NpuProbe = { usable: boolean; reason: NpuReason; detail?: string };

const KNOWN: ReadonlySet<string> = new Set<NpuReason>([
  "ok", "not_android", "native_plugin_missing", "native_player_required", "abi_not_arm64", "soc_unsupported", "runtime_libs_missing",
  "model_missing", "model_hash_mismatch", "session_create_failed", "cpu_fallback_detected", "warmup_failed",
  "golden_mismatch", "too_slow", "thermal", "power_saver", "user_disabled",
]);

let cached: Promise<NpuProbe> | null = null;

export function probeNpu(): Promise<NpuProbe> {
  if (!cached) cached = run();
  return cached;
}

async function run(): Promise<NpuProbe> {
  if (platform !== "android") return { usable: false, reason: "not_android" };
  try {
    const r = await invoke<{ npu?: { usable?: unknown; reason?: unknown } }>("plugin:hgvideo|probe");
    const reason = typeof r?.npu?.reason === "string" && KNOWN.has(r.npu.reason) ? (r.npu.reason as NpuReason) : "session_create_failed";
    // usable 只认插件显式给出的 true 且原因码为 ok，其它任何形态都按不可用处理。
    const usable = r?.npu?.usable === true && reason === "ok";
    return { usable, reason: usable ? "ok" : (reason === "ok" ? "session_create_failed" : reason) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e ?? "");
    return { usable: false, reason: "native_plugin_missing", detail: msg.slice(0, 160) };
  }
}
