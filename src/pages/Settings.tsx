import React, { useEffect, useState, type ReactNode } from "react";
import "../settings-redesign.css";
import { api, APP_VERSION, hostOf, logLine, platform, type UpdateInfo } from "../api";
import { useStore } from "../store";
import { Modal, Toggle } from "../components/ui";
import { copyPlaybackLog, initPlaybackLog, setPlaybackLog, tracePlayback, usePlaybackLog } from "../playbackDiagnostics";
import { formatNetDiag, shortVerdict } from "../netDiagReport";
import { copyText } from "../clipboard";
import { AutoWatermarkSetting } from "../watermark/autoPlayback";
import { IBack, IBoltF, IBroom, IChevR, IGlobe, IHeart, IInfo, ILink, ILockF, IMoon, IPlayF, IRefresh, ISettings, ISparkF, ISun, IVolMute } from "../icons";
import { IDLE_CHOICES, TABS, type Tab } from "../store";

const TAB_LABEL: Record<Tab, string> = { home: "首页", search: "搜索", category: "分类", profile: "我的" };
import { sourceName } from "../sources";
import ReleaseNotes from "../components/ReleaseNotes";

/* 独立设置页：线路 / 外观 / 播放 / 本地数据 / 清理缓存 / 网络诊断 / 关于
   入口：Windows 侧栏「设置」、Android「我的」右上角齿轮 */
export default function Settings({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push, theme, setTheme, favs, history, muteOnStartup, setMuteOnStartup, swipeEp, setSwipeEp, preferHevc, setPreferHevc, strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity, toast,
    idleSecs, setIdleSecs, idleTransparency, setIdleTransparency, sources, sourceChecks, lineEpoch, startupTab, setStartupTab } = useStore();
  const [feedback, setFeedback] = useState(false);
  const [lastVerdict, setLastVerdict] = useState("");
  /* 当前视频源以 Rust line_state().base 为准 */
  const [curBase, setCurBase] = useState("");
  const [lineErr, setLineErr] = useState(false);
  useEffect(() => {
    let alive = true;
    api.lineState().then((st) => { if (alive) { setCurBase(st.base); setLineErr(false); } }).catch(() => { if (alive) setLineErr(true); });
    return () => { alive = false; };
  }, [lineEpoch]);
  const curEntry = sources.find((e) => e.url === curBase);
  const curName = curEntry ? sourceName(curEntry) : hostOf(curBase);
  const curCheck = curBase ? sourceChecks[curBase] : undefined;
  const [about, setAbout] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  /** 应用内更新进行到哪一步（空串=没在更新） */
  const [updating, setUpdating] = useState("");
  const playbackLog = usePlaybackLog();
  const [copyingLog, setCopyingLog] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagReport, setDiagReport] = useState<string | null>(null);
  const [copyingReport, setCopyingReport] = useState(false);

  useEffect(() => { void initPlaybackLog(); }, []);

  const checkUpdate = async () => {
    setChecking(true);
    try {
      const info = await api.checkUpdate();
      if (info.has_update) setUpdate(info);
      else toast(`已是最新版本 v${info.current}`, "ok");
    } catch (e) {
      toast((e as Error).message || "检查更新失败", "info");
    } finally {
      setChecking(false);
    }
  };
  /** 更新：用系统浏览器打开下载页，由系统/浏览器完成下载与安装。
   *
   * 不再自己下载 APK 并调安装器 —— 那条路在安卓上要额外过 FileProvider
   * 与「安装未知应用」授权，失败点多，体验并不比浏览器好。
   */
  const doUpdate = async () => {
    if (!update) return;
    setUpdating("打开中…");
    try {
      await api.openUrl(update.url);
    } catch (e) {
      await copyText(update.url)
        .then(() => toast("下载地址已复制，可在浏览器粘贴打开", "ok"))
        .catch(() => toast((e as Error).message || "打开失败", "info"));
    } finally {
      setUpdating("");
    }
  };

  const Section = ({ title, children }: { title: string; children: ReactNode }) => (
    <>
      <h2 className="settings-section-title">{title}</h2>
      <div className="settings-section-card rounded-(--r-md) bg-s2 divide-y divide-s3">{children}</div>
    </>
  );

  return (
    <div className="settings-page absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 relative overflow-hidden bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(90% 120% at 100% 0%, var(--p-pc) 0%, transparent 60%)", opacity: 0.32 }} />
        <div className="relative px-3 pt-2 pb-4">
          <button onClick={onBack} aria-label="返回" className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
          <div className="px-2 mt-1 flex items-end justify-between">
            <div>
              <div className="flex items-center gap-2">
                <span className="w-9 h-9 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center"><ISettings size={20} strokeWidth={1.7} /></span>
                <span className="text-[24px] font-bold tracking-wide text-on">设置</span>
              </div>
              <div className="text-[11px] text-mut mt-1">通用 · 播放 · 视频源 · 数据 · 关于</div>
            </div>
          </div>
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-1 pb-10">
        <div className={wide ? "max-w-[720px] mx-auto" : ""}>
          <Section title="通用">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary">{theme === "dark" ? <IMoon size={16} /> : <ISun size={16} />}</span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">深色外观</div>
                <div className="text-[10.5px] text-mut">切换深色或浅色界面</div>
              </div>
              <Toggle on={theme === "dark"} onChange={(on) => setTheme(on ? "dark" : "light")} label="深色外观" />
            </div>
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IVolMute size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">启动时静音</div>
                <div className="text-[10.5px] text-mut">默认开启，每次启动均静音；关闭后记住上次静音状态。下次启动生效。</div>
              </div>
              <Toggle on={muteOnStartup} onChange={setMuteOnStartup} label="启动时静音" />
            </div>
            <div className="px-3.5 py-3">
              <div className="flex items-center gap-3">
                <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IGlobe size={15} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] text-on">启动时打开的页面</div>
                  <div className="text-[10.5px] text-mut">下次启动生效，不影响当前页面</div>
                </div>
              </div>
              <div className="mt-2.5 flex bg-s3 rounded-(--r-ctl) p-1" role="radiogroup" aria-label="启动时打开的页面">
                {TABS.map((t) => (
                  <button key={t} type="button" role="radio" aria-checked={startupTab === t}
                    onClick={() => { if (t !== startupTab) { setStartupTab(t); toast(`下次启动将打开「${TAB_LABEL[t]}」`, "ok"); } }}
                    className={`flex-1 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${startupTab === t ? "" : "text-mut"}`}
                    style={startupTab === t ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>
                    {TAB_LABEL[t]}
                  </button>
                ))}
              </div>
            </div>
          </Section>

          <Section title="播放">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IPlayF size={14} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">上下划切集</div>
                <div className="text-[10.5px] text-mut">开启后优先切换上一集或下一集；没有相邻集时切换视频。关闭后上下滑动切换视频。播放器中也可调整。</div>
              </div>
              <Toggle on={swipeEp} onChange={setSwipeEp} label="上下划切集" />
            </div>
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IBoltF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">优先高清</div>
                <div className="text-[10.5px] text-mut">有高清就用 HEVC，播不了会自动切回标准</div>
              </div>
              <Toggle on={preferHevc} onChange={setPreferHevc} label="优先高清" />
            </div>
            <div className="px-3.5 py-3">
              <div className="flex items-center gap-3">
                <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><ISparkF size={15} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] text-on">闲置时自动隐藏控件</div>
                  <div className="text-[10.5px] text-mut">播放时无操作先淡化、再隐藏，轻点画面恢复</div>
                </div>
              </div>
              <div className="mt-2.5 flex bg-s3 rounded-(--r-ctl) p-1" role="radiogroup" aria-label="闲置时自动隐藏控件">
                {IDLE_CHOICES.map((v) => (
                  <button key={v} type="button" role="radio" aria-checked={idleSecs === v} onClick={() => setIdleSecs(v)}
                    className={`flex-1 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${idleSecs === v ? "" : "text-mut"}`}
                    style={idleSecs === v ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>
                    {v === 0 ? "关" : `${v} 秒`}
                  </button>
                ))}
              </div>
            </div>
            {idleSecs !== 0 && (
              <div className="flex items-center gap-3 px-3.5 py-3">
                <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IMoon size={15} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] text-on">淡化透明度</div>
                  <input type="range" min={10} max={90} step={5} value={idleTransparency} aria-label="淡化透明度"
                    onChange={(e) => setIdleTransparency(Number(e.target.value))}
                    className="hg-range w-full mt-2" style={{ "--fill": `${((idleTransparency - 10) / 80) * 100}%` } as React.CSSProperties} />
                </div>
                <span className="w-10 text-right text-[12px] font-semibold text-on tabular-nums">{idleTransparency}%</span>
              </div>
            )}
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IInfo size={15} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">播放手势</div>
                <div className="text-[10.5px] text-mut">双击左/右 ±10 秒 · 双击中间暂停 · 长按倍速，左右调速，上滑锁定</div>
              </div>
            </div>
          </Section>

          <Section title="视频源与连接">
            <button onClick={() => push({ kind: "sources" })} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
              <span className="relative w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary">
                <IGlobe size={16} />
                <span aria-hidden="true" className={`absolute -right-0.5 -bottom-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-[var(--p-s2,#1b1f27)] ${curCheck ? (curCheck.ok ? "bg-mint" : "bg-danger") : "bg-dim"}`} />
              </span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">视频源</div>
                <div className="text-[10.5px] text-mut truncate">
                  {lineErr ? "读取视频源失败" : `当前：${curBase ? curName : "读取中…"} · 共 ${sources.length} 个`}
                  {curCheck ? ` · ${curCheck.ok ? "可用" : "不可用"}` : " · 未检测"}
                </div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><ILockF size={15} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">严格安全模式</div>
                <div className="text-[10.5px] text-mut">
                  {cliRelaxed
                    ? "已由启动参数 --no-strict 切换为兼容模式；可手动重新开启"
                    : "默认开启，防上游投毒与内网探测；若导致正文或特殊代理异常可关闭（或用 --no-strict 启动）"}
                </div>
              </div>
              <Toggle
                on={strictSecurity}
                disabled={!strictSecurityReady || securityPending}
                onChange={(on) => {
                  void setStrictSecurity(on).then(() => {
                    toast(on ? "已开启严格安全模式" : "已切换为兼容模式（关闭激进清洗与守卫）", "info");
                  }).catch(() => toast("安全设置保存失败，已保持原模式", "info"));
                }}
                label="严格安全模式"
              />
            </div>
            {/* 打不开时先点这里：把 DNS / 代理 / HTTP 结果复制给维护者 */}
            <button disabled={diagnosing} onClick={async () => {
              setDiagnosing(true);
              try {
                const diag = await api.netDiag();
                // 落盘走原始 JSON（便于脚本统计），复制给对方的是分段可读报告。
                logLine(`[net_diag] ${JSON.stringify(diag)}`);
                const http = (diag.http ?? {}) as { ms?: number; status?: number };
                const dns = (diag.dns ?? {}) as { count?: number; has_fake_ip?: boolean };
                const env = (diag.env ?? {}) as Record<string, unknown>;
                tracePlayback("net.diag", {
                  verdict: String(diag.verdict ?? ""),
                  host: hostOf(String(diag.host ?? "")), http_status: http.status ?? null, http_ms: http.ms ?? null,
                  dns_count: dns.count ?? null, fake_ip: dns.has_fake_ip ?? null,
                  proxy: Object.values(env).some(Boolean), strict: strictSecurity,
                });
                const report = formatNetDiag(diag);
                setLastVerdict(shortVerdict(diag));
                try {
                  await copyText(report);
                  toast(`诊断已复制 · ${shortVerdict(diag)}`, "ok");
                } catch {
                  setDiagReport(report);
                  toast("诊断已完成，复制失败，可在报告中重试", "info");
                }
              } catch (e) {
                const detail = e instanceof Error ? e.message : typeof e === "string" ? e : "请稍后重试";
                toast(`网络诊断失败：${detail}`, "info");
              } finally {
                setDiagnosing(false);
              }
            }} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable disabled:opacity-60">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><ILink size={16} /></span>
              <div className="flex-1">
                <div className="text-[12.5px] text-on">{diagnosing ? "正在诊断…" : "网络诊断"}</div>
                <div className="text-[10.5px] text-mut">DNS / TCP / 系统代理 / 官网连通性，一键复制带结论的报告</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </Section>

          <Section title="数据与存储">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IHeart size={16} /></span>
              <div className="flex-1">
                <div className="text-[12.5px] text-on">本地喜欢</div>
                <div className="text-[10.5px] text-mut">{favs.length} 部收藏 · {history.length} 条观看记录</div>
              </div>
            </div>
            <button onClick={() => setClearOpen(true)} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IBroom size={16} /></span>
              <div className="flex-1">
                <div className="text-[12.5px] text-on">清理缓存</div>
                <div className="text-[10.5px] text-mut">清除封面与播放列表缓存，保留收藏和观看记录</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </Section>

          <Section title="诊断">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IInfo size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">播放诊断日志</div>
                <div className="text-[10.5px] text-mut">版本、平台、当前线路和播放失败原因始终记录；开关只额外记录拖动与缓冲细节</div>
                {playbackLog.error && <div role="alert" className="text-[10.5px] text-danger">{playbackLog.error}</div>}
              </div>
              <Toggle label="播放诊断日志" on={playbackLog.enabled} disabled={!playbackLog.ready || playbackLog.pending}
                onChange={(on) => { void setPlaybackLog(on).then(() => toast(on ? "已开启播放诊断，请复现问题" : "已关闭播放诊断，已有日志保留", "ok")).catch(() => toast("日志设置保存失败，请重试", "info")); }} />
            </div>
            <button disabled={!playbackLog.ready || playbackLog.pending || copyingLog} onClick={async () => {
              setCopyingLog(true);
              try { await copyPlaybackLog(); toast("播放诊断日志已复制", "ok"); }
              catch (e) { toast((e as Error).message || "复制日志失败", "info"); }
              finally { setCopyingLog(false); }
            }} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable disabled:opacity-60">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><ILink size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">{copyingLog ? "正在复制…" : "复制播放诊断日志"}</div>
                <div className="text-[10.5px] text-mut break-all">含版本、平台、当前线路、播放失败原因，粘贴即完整{playbackLog.path ? ` · ${playbackLog.path}` : ""}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </Section>

          <Section title="实验功能">
            <AutoWatermarkSetting />
            <button onClick={() => push({ kind: "owned" })} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IPlayF size={14} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] text-on">本地视频（自有素材）</div>
                <div className="text-[10.5px] text-mut">本地授权素材的手动处理与原生实验入口；正常播放自动接口须另行确认权利</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </Section>

          <Section title="关于与反馈">
            <button onClick={checkUpdate} disabled={checking} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable disabled:opacity-60">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IRefresh size={16} /></span>
              <div className="flex-1">
                <div className="text-[12.5px] text-on">检查更新</div>
                <div className="text-[10.5px] text-mut">{checking ? "检查中…" : `当前 v${APP_VERSION} · 对比 GitHub Release`}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
            <button onClick={() => setFeedback(true)} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><ILink size={16} /></span>
              <div className="flex-1">
                <div className="text-[12.5px] text-on">问题反馈</div>
                <div className="text-[10.5px] text-mut">复制诊断信息 · 打开 GitHub Issues</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
            <button onClick={() => setAbout(true)} className="w-full flex items-center gap-3 px-3.5 py-3 text-left pressable">
              <span className="w-8 h-8 rounded-full bg-s3 flex items-center justify-center text-primary"><IInfo size={16} /></span>
              <div className="flex-1">
                <div className="text-[12.5px] text-on">关于 HGhubX</div>
                <div className="text-[10.5px] text-mut">版本 {APP_VERSION} · 仅限非商业使用</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </button>
          </Section>

          <div className="text-center text-[10px] text-dim mt-5">HGhubX {APP_VERSION} · {platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} 客户端</div>
        </div>
      </div>

      <Modal open={diagReport !== null} onClose={() => setDiagReport(null)} width={520}>
        <div className="p-5">
          <h2 className="text-[14.5px] font-bold text-on">网络诊断报告</h2>
          <p className="text-[12px] text-mut mt-2">诊断已完成，自动复制未成功。可以重试复制，或在下方选择报告文字。</p>
          <textarea readOnly aria-label="网络诊断报告" value={diagReport ?? ""}
            className="w-full h-64 mt-3 p-3 rounded-(--r-sm) bg-s3 text-[11px] text-on resize-none" />
          <div className="flex gap-2 mt-4">
            <button onClick={() => setDiagReport(null)} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on pressable">关闭</button>
            <button disabled={copyingReport} onClick={async () => {
              if (diagReport === null) return;
              setCopyingReport(true);
              try { await copyText(diagReport); toast("网络诊断报告已复制", "ok"); setDiagReport(null); }
              catch { toast("复制失败，请选择报告文字手动复制", "info"); }
              finally { setCopyingReport(false); }
            }} className="flex-1 h-9 rounded-(--r-ctl) brand-grad text-[12.5px] pressable disabled:opacity-60">{copyingReport ? "正在复制…" : "复制报告"}</button>
          </div>
        </div>
      </Modal>

      <Modal open={about} onClose={() => setAbout(false)} width={392}>
        <div className="p-5">
          <div className="flex items-center gap-3">
            <span className="w-11 h-11 rounded-(--r-sm) brand-grad glow-neon flex items-center justify-center text-on-primary text-[17px] font-black">H</span>
            <div>
              <div className="text-[16px] font-bold text-on leading-tight">HGhubX</div>
              <div className="text-[11px] text-mut mt-0.5">HGhubX 客户端 v{APP_VERSION}</div>
            </div>
          </div>

          <p className="text-[12px] text-on/70 leading-relaxed mt-4">
            基于 Rust + Tauri 2 构建的跨平台客户端，支持 Windows、macOS、Linux、Android 与 iOS。
            界面遵循 Fluent 设计语言，播放器采用沉浸式竖屏信息流。
          </p>

          <div className="mt-4 rounded-(--r-sm) bg-s3/60 p-3 text-[11px] text-mut leading-relaxed">
            本项目仅供学习与交流，所有内容均来自上游站点，客户端不存储、不分发任何视频内容。
            请于 24 小时内删除相关资源，并支持正版。
          </div>

          <div className="mt-4 divide-y divide-s3">
            <button onClick={() => { api.openUrl("https://github.com/zxsos/HGhubX").catch(() => { copyText("https://github.com/zxsos/HGhubX").then(() => toast("仓库地址已复制", "ok")).catch(() => {}); }); }}
              className="w-full flex items-center gap-2 py-2.5 text-left pressable">
              <ILink size={15} className="text-mut" />
              <span className="text-[12px] text-on/85">github.com/zxsos/HGhubX</span>
              <span className="ml-auto text-[10.5px] text-primary">复制</span>
            </button>
            <button onClick={() => { copyText("https://huangguoai.com").then(() => toast("站点地址已复制", "ok")).catch(() => {}); }}
              className="w-full flex items-center gap-2 py-2.5 text-left pressable">
              <ILink size={15} className="text-mut" />
              <span className="text-[12px] text-on/85">huangguoai.com</span>
              <span className="ml-auto text-[10.5px] text-primary">复制</span>
            </button>
            <button onClick={() => { setAbout(false); setFeedback(true); }} className="w-full flex items-center gap-2 py-2.5 text-left pressable">
              <ILink size={15} className="text-mut" />
              <span className="text-[12px] text-on/85">问题反馈</span>
              <span className="ml-auto text-[10.5px] text-primary">打开</span>
            </button>
            <div className="flex items-center gap-2 py-2.5">
              <IInfo size={15} className="text-mut" />
              <span className="text-[12px] text-on/85">PolyForm Noncommercial 1.0.0</span>
              <span className="ml-auto text-[10.5px] text-mut">仅限非商业</span>
            </div>
          </div>

          <button onClick={() => setAbout(false)} className="mt-4 w-full h-9 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on pressable">知道了</button>
        </div>
      </Modal>

      <Modal open={feedback} onClose={() => setFeedback(false)} width={360}>
        <div className="p-5">
          <div className="text-[14.5px] font-bold text-on">问题反馈</div>
          <p className="text-[12px] text-mut leading-relaxed mt-2">
            先复制诊断信息（版本、平台、最近一次网络诊断结论，不含账号与地址），再到 GitHub Issues 描述问题并粘贴。
          </p>
          <div className="flex flex-col gap-2 mt-4">
            <button onClick={() => {
              const info = [
                `HGhubX v${APP_VERSION}`,
                `平台：${platform}`,
                `视频源：${curBase ? hostOf(curBase) : "未知"}${curCheck ? `（最近检测${curCheck.ok ? "可用" : `不可用${curCheck.status ? ` HTTP ${curCheck.status}` : ""}`}）` : ""}`,
                `网络诊断：${lastVerdict || "本次未运行（设置 → 网络诊断）"}`,
              ].join("\n");
              copyText(info).then(() => toast("诊断信息已复制", "ok")).catch(() => toast("复制失败", "info"));
            }} className="h-10 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on pressable">复制诊断信息</button>
            <button onClick={() => {
              const url = "https://github.com/zxsos/HGhubX/issues";
              api.openUrl(url).catch(() => copyText(url).then(() => toast("Issues 地址已复制", "ok")).catch(() => toast("打开失败", "info")));
            }} className="h-10 rounded-(--r-ctl) bg-primary text-[12.5px] font-semibold text-on-primary pressable">打开 GitHub Issues</button>
            <button onClick={() => setFeedback(false)} className="h-9 rounded-(--r-ctl) text-[12px] text-mut pressable">关闭</button>
          </div>
        </div>
      </Modal>

      <Modal open={clearOpen} onClose={() => setClearOpen(false)} width={330}>
        <div className="p-5">
          <div className="text-[14.5px] font-bold text-on">清理缓存</div>
          <p className="text-[12px] text-mut leading-relaxed mt-2">
            只清除封面与播放列表缓存（解密图 / m3u8）。收藏、观看记录、搜索历史与登录状态都会保留。
          </p>
          <div className="flex gap-2 mt-5">
            <button onClick={() => setClearOpen(false)} className="flex-1 h-9 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on/80 pressable">取消</button>
            <button disabled={clearing} onClick={async () => {
              setClearing(true);
              try { await api.clearCache(); } catch { /* 忽略 */ }
              setClearing(false);
              setClearOpen(false);
              toast("缓存已清理", "ok");
            }} className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12.5px] font-semibold text-on-primary pressable disabled:opacity-60">
              {clearing ? "清理中…" : "确定清理"}
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={!!update?.has_update} onClose={() => setUpdate(null)} width={392}>
        <div className="p-5">
          <div className="text-[15px] font-bold text-on">发现新版本</div>
          <p className="text-[11.5px] text-mut mt-1.5">
            v{update?.current} → <b className="text-on">v{update?.latest}</b>
            {update?.published_at ? ` · ${update.published_at.slice(0, 10)}` : ""}
          </p>
          {!!update?.notes && (
            <div className="mt-3 scroll-y rounded-(--r-sm) bg-s2 p-3" style={{ maxHeight: "50vh" }}>
              <ReleaseNotes text={update.notes} />
            </div>
          )}
          <div className="flex gap-2 mt-4">
            <button onClick={() => setUpdate(null)} disabled={!!updating}
              className="flex-1 h-9 rounded-(--r-ctl) bg-s3 text-[12.5px] text-on/80 pressable disabled:opacity-60">稍后</button>
            <button onClick={() => void doUpdate()} disabled={!!updating}
              className="flex-1 h-9 rounded-(--r-ctl) bg-primary text-[12.5px] font-semibold text-on-primary pressable disabled:opacity-60">
              {updating || "前往下载"}
            </button>
          </div>
          <div className="text-[10px] text-dim mt-2.5 break-all">{update?.url}</div>
        </div>
      </Modal>
    </div>
  );
}
