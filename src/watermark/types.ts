/* 水印处理契约（docs/watermark-npu-design.md §5）。
 * 坐标一律为视频像素归一化坐标（0–1，相对解码后宽高），与 object-fit / 缩放无关。 */

export type Rect = { x: number; y: number; w: number; h: number };

/** 位置轮换水印的存在性模板：参考帧上候选区的梯度幅值，按行展开，0–255。 */
export type GradTemplate = { w: number; h: number; data: number[] };

export type MaskSpec =
  | { kind: "fixed"; rects: Rect[]; dilatePx: number; featherPx: number;
      ranges?: { from: number; to: number }[] }
  | { kind: "switching"; candidates: Rect[]; dilatePx: number; featherPx: number;
      holdFrames: number; template?: GradTemplate }
  | { kind: "tracked"; template: { ref: Rect; atSeconds: number; grad?: GradTemplate };
      searchPx: number; dilatePx: number; featherPx: number };

export type WmPreference = "quality" | "balanced" | "saver";

export type WmConfig = {
  enabled: boolean;
  mask: MaskSpec;
  preference: WmPreference;
};

/** 素材来源类别：由打开路径决定，不从 URL 推断。 */
export type SourceKind = "upstream" | "owned";

export type WmBackend = "off" | "shader_webgl" | "shader_gl" | "npu_qnn_htp";

export type NpuReason =
  | "ok" | "not_android" | "native_plugin_missing" | "native_player_required" | "abi_not_arm64" | "soc_unsupported"
  | "runtime_libs_missing" | "model_missing" | "model_hash_mismatch"
  | "session_create_failed" | "cpu_fallback_detected" | "warmup_failed"
  | "golden_mismatch" | "too_slow" | "thermal" | "power_saver" | "user_disabled"
  | "probing";

/** S0 直通 · S1 着色器 · S2/S3 仅 NPU 后端可达（本前端实现永远不会给出 S2/S3）。 */
export type WmTier = "S0" | "S1" | "S2" | "S3";

/** backend 为 off 时的原因，界面直接展示。 */
export type WmOffReason =
  | "disabled" | "not_owned" | "no_mask" | "webgl2_unavailable" | "context_lost"
  | "gl_error" | "unsupported_source" | "governor";

export type WmStats = {
  /** 实际经着色器出帧的帧数 */
  frames: number;
  /** rVFC 报告的 presentedFrames 跳号累计：说明有帧没经过画布处理就被替换 */
  skippedFrames: number;
  /** 浏览器播放质量统计里的丢帧（含与本功能无关的丢帧） */
  droppedFrames: number;
  /** 每帧 JS 侧提交耗时（含同步回读），毫秒；不是 GPU 耗时 */
  cpuP50Ms: number;
  cpuP95Ms: number;
  /** 检测/跟踪回读耗时 p95，毫秒（只在有检测的帧计） */
  detectP95Ms: number;
  detectEvery: number;
  temporal: boolean;
};

export type TrackState = "none" | "searching" | "locked" | "lost";

export type WmStatus = {
  backend: WmBackend;
  offReason?: WmOffReason;
  npu: {
    usable: boolean;
    reason: NpuReason;
    detail?: string;
  };
  tier: WmTier;
  /** NPU 推理间隔；无 NPU 后端时固定为 0 */
  inferEvery: number;
  /** 当前生效的遮罩矩形（归一化），供界面描边 */
  activeRects: Rect[];
  track: TrackState;
  /** 最近一次换档的原因 */
  tierReason?: string;
  stats: WmStats;
};

export const EMPTY_STATS: WmStats = {
  frames: 0, skippedFrames: 0, droppedFrames: 0, cpuP50Ms: 0, cpuP95Ms: 0, detectP95Ms: 0, detectEvery: 0, temporal: false,
};

export const MAX_RECTS = 8;

export const BACKEND_LABEL: Record<WmBackend, string> = {
  off: "未处理（直通）",
  shader_webgl: "WebGL2 着色器（GPU，非 NPU）",
  shader_gl: "原生 GL 着色器（GPU，非 NPU）",
  npu_qnn_htp: "NPU（QNN HTP）",
};

export const OFF_REASON_LABEL: Record<WmOffReason, string> = {
  disabled: "处理已关闭",
  not_owned: "非自有素材，处理禁用",
  no_mask: "尚未标注水印区域",
  webgl2_unavailable: "当前 WebView 不支持 WebGL2",
  context_lost: "GPU 上下文丢失，已直通",
  gl_error: "着色器出错，已直通",
  unsupported_source: "该素材无法读取画面（跨源或格式不支持）",
  governor: "功耗策略已暂停处理",
};

export const NPU_REASON_LABEL: Record<NpuReason, string> = {
  ok: "可用",
  probing: "检测中",
  not_android: "仅 Android 原生路径可接 NPU，当前平台不是 Android",
  native_plugin_missing: "原生视频插件（hgvideo）未提供可访问的探测命令",
  native_player_required: "本 WebView 不使用 NPU；请在原生实验播放器内启用并查看实测状态",
  abi_not_arm64: "非 arm64 设备",
  soc_unsupported: "芯片不在已验证列表",
  runtime_libs_missing: "缺少 QNN 运行库",
  model_missing: "缺少修补模型",
  model_hash_mismatch: "模型校验失败",
  session_create_failed: "NPU 会话创建失败",
  cpu_fallback_detected: "模型存在 CPU 回退算子",
  warmup_failed: "NPU 预热失败",
  golden_mismatch: "NPU 输出与基准不符",
  too_slow: "NPU 推理超出时延预算",
  thermal: "温控限制",
  power_saver: "省电模式",
  user_disabled: "用户已关闭",
};
