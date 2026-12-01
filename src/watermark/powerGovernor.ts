import type { WmPreference } from "./types";

/* 着色器路径（L0）的功耗档位（设计 §7.2 的 S1 内细分）。
 * 没有 NPU 后端，所以这里能调的只有：检测/跟踪的回读频率、时域混合是否开启。
 * 降档立即生效，升档需持续稳定 30 秒，避免来回抖动。所有输入都是实测信号：
 *   - 画布处理跳帧率（rVFC presentedFrames 跳号）、每帧 JS 提交耗时 p95；
 *   - 电量与充电状态（仅在 WebView 暴露 Battery Status API 时可用，否则不参与）。 */

export type Preset = { level: 0 | 1 | 2; name: WmPreference; detectEvery: number; temporal: boolean };

export const PRESETS: readonly Preset[] = [
  { level: 0, name: "quality", detectEvery: 1, temporal: true },
  { level: 1, name: "balanced", detectEvery: 2, temporal: true },
  { level: 2, name: "saver", detectEvery: 4, temporal: false },
];

const levelOf = (p: WmPreference) => (p === "quality" ? 0 : p === "balanced" ? 1 : 2);
const UPGRADE_STABLE_MS = 30_000;

/** 一个统计窗口。frames＝经画布处理的帧，skipped＝视频已呈现但未经处理的帧，windowMs＝窗口实际时长。 */
export type WindowSample = { frames: number; skipped: number; cpuP95Ms: number; frameIntervalMs: number; windowMs: number; now: number };

/** 窗口有效的最低条件：不要求“处理满多少帧”，否则卡到每秒只处理几帧时反而永远不降档。
 *  已呈现帧（处理＋跳过）反映的是视频本身的帧率，卡顿越严重跳过越多，样本反而足。 */
const MIN_WINDOW_MS = 500;
const MIN_PRESENTED = 3;

export class PowerGovernor {
  private level: 0 | 1 | 2;
  private pref: 0 | 1 | 2;
  private batteryCap: 0 | 1 | 2 = 0;
  /** 连续正常窗口的起点；任何异常、临界或无有效样本的窗口都会清空。 */
  private stableSince: number | null = null;
  reason = "preference";

  constructor(pref: WmPreference, _now: number) {
    this.pref = levelOf(pref) as 0 | 1 | 2;
    this.level = this.pref;
  }

  get preset(): Preset { return PRESETS[this.level]; }

  private floor() { return Math.max(this.pref, this.batteryCap) as 0 | 1 | 2; }

  private set(l: 0 | 1 | 2, reason: string, now: number) {
    if (l === this.level) return false;
    this.level = l;
    this.reason = reason;
    this.stableSince = null;
    void now;
    return true;
  }

  setPreference(p: WmPreference, now: number) {
    this.pref = levelOf(p) as 0 | 1 | 2;
    return this.set(this.floor(), "preference", now);
  }

  /** level 0–1；charging 未知时传 null 不参与判断。 */
  setBattery(level: number, charging: boolean | null, now: number) {
    if (charging === null || charging) this.batteryCap = 0;
    else this.batteryCap = level < 0.15 ? 2 : level < 0.3 ? 1 : 0;
    if (this.level < this.floor()) return this.set(this.floor(), "battery_low", now);
    return false;
  }

  /** 每个统计窗口调用一次；返回是否换档。 */
  sample(s: WindowSample): boolean {
    const floor = this.floor();
    if (this.level < floor) return this.set(floor, "floor", s.now);
    const presented = s.frames + s.skipped;
    if (s.windowMs < MIN_WINDOW_MS || presented < MIN_PRESENTED) {
      // 暂停、刚恢复等没有有效样本的窗口不能算作“正常”，稳定计时重来
      this.stableSince = null;
      return false;
    }
    const skipRatio = s.skipped / presented;
    const slow = s.frames >= 2 && s.cpuP95Ms > 0.5 * s.frameIntervalMs;
    if (skipRatio > 0.05 || slow) {
      this.stableSince = null;
      if (this.level < 2) return this.set((this.level + 1) as 1 | 2, skipRatio > 0.05 ? "frames_skipped" : "slow_frame", s.now);
      return false;
    }
    if (skipRatio > 0.01) { this.stableSince = null; return false; }
    if (this.stableSince === null) this.stableSince = s.now - s.windowMs;
    if (this.level > floor && s.now - this.stableSince >= UPGRADE_STABLE_MS) {
      this.set((this.level - 1) as 0 | 1, "recovered", s.now);
      // 再升一档需要另一个连续 30 秒
      this.stableSince = s.now;
      return true;
    }
    return false;
  }
}
