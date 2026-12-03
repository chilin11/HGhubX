import React, { useEffect, useRef, useState } from "react";
import { cover } from "../api";
import { useStore } from "../store";
import { pushBack } from "../back";
import { IBoltF, ICheck, IClose, IGlobe, IHeartF, ISparkF, IStarF } from "../icons";

/* ——— 头像 ——— */
export function Avatar({ hue = 250, icon, name, size = 40, ring = false, className = "" }: {
  hue?: number; icon?: React.ReactNode; name?: string; size?: number; ring?: boolean; className?: string;
}) {
  const inner = (
    <div className="w-full h-full rounded-full flex items-center justify-center overflow-hidden font-semibold"
      style={{ background: `hsl(${hue} 22% 30%)`, color: `hsl(${hue} 70% 88%)` }}>
      {icon ?? <span style={{ fontSize: size * 0.42 }} className="leading-none">{(name || "H").replace(/^@/, "")[0].toUpperCase()}</span>}
    </div>
  );
  return (
    <div className={`shrink-0 ${className}`} style={{ width: size, height: size }}>
      {ring ? <div className="w-full h-full rounded-full p-[2px] bg-primary"><div className="w-full h-full rounded-full bg-bg p-[2px]">{inner}</div></div> : inner}
    </div>
  );
}

/** 打开期间把「关闭」压入返回栈：安卓系统返回先关弹层，再退页面。 */
export function useBackLayer(open: boolean, onClose: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    return pushBack(() => { ref.current(); return true; });
  }, [open]);
}

/* ——— 底部弹层 ——— */
export function Sheet({ open, onClose, children, z = "z-40" }: { open: boolean; onClose: () => void; children: React.ReactNode; z?: string }) {
  useBackLayer(open, onClose);
  const [render, setRender] = useState(open);
  useEffect(() => {
    if (open) setRender(true);
    else { const t = window.setTimeout(() => setRender(false), 230); return () => window.clearTimeout(t); }
  }, [open]);
  if (!render) return null;
  return (
    <div className={`absolute inset-0 ${z}`}>
      <div className={`absolute inset-0 ${open ? "a-fade" : "opacity-0 transition-opacity duration-200"}`}
        style={{ background: "rgba(0,0,0,.55)" }} onClick={onClose} />
      <div className={`absolute bottom-0 inset-x-0 bg-s2 elev-3 overflow-hidden ${open ? "a-sheet" : "a-sheet-out"}`}
        style={{ paddingBottom: "var(--sab, 0px)", borderTopLeftRadius: "var(--r-lg)", borderTopRightRadius: "var(--r-lg)" }}>
        <div className="pt-3 pb-1 flex justify-center"><div className="w-8 h-1 rounded-full bg-dim/70" /></div>
        {children}
      </div>
    </div>
  );
}

/* ——— 居中弹窗 ——— */
export function Modal({ open, onClose, children, width = 340 }: { open: boolean; onClose: () => void; children: React.ReactNode; width?: number }) {
  useBackLayer(open, onClose);
  const [render, setRender] = useState(open);
  useEffect(() => {
    if (open) setRender(true);
    else { const t = window.setTimeout(() => setRender(false), 200); return () => window.clearTimeout(t); }
  }, [open]);
  if (!render) return null;
  return (
    <div className="absolute inset-0 z-[55] flex items-center justify-center p-6">
      <div className={`absolute inset-0 bg-black/65 backdrop-blur-sm ${open ? "a-fade" : "opacity-0 transition-opacity"}`} onClick={onClose} />
      <div className={`relative bg-s3 rounded-(--r-lg) elev-3 ${open ? "a-scale-in" : "opacity-0 scale-90 transition-all"}`} style={{ width, maxWidth: "100%" }}>
        {children}
      </div>
    </div>
  );
}

/* ——— 开关 ——— */
export function Toggle({ on, onChange, label, disabled = false }: { on: boolean; onChange: (b: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button disabled={disabled} onClick={() => onChange(!on)} aria-pressed={on} aria-label={label}
      className={`relative w-[46px] h-[26px] rounded-full transition-colors duration-200 disabled:opacity-50 disabled:cursor-wait ${on ? "bg-primary" : "bg-s4"}`}>
      <span className={`absolute top-[3px] w-5 h-5 rounded-full elev-1 transition-all duration-200 ${on ? "left-[23px] bg-on-primary" : "left-[3px] bg-mut"}`} />
    </button>
  );
}

/* ——— 空状态 ——— */
export function Empty({ icon, title, sub, action, onAction }: {
  icon: React.ReactNode; title: string; sub?: string; action?: string; onAction?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-16 px-8 text-center a-rise">
      <div className="w-16 h-16 rounded-(--r-md) tonal flex items-center justify-center mb-4">{icon}</div>
      <div className="text-[15px] font-semibold text-on/90">{title}</div>
      {sub && <div className="text-xs text-mut mt-1.5 leading-relaxed">{sub}</div>}
      {action && (
        <button onClick={onAction} className="mt-5 px-6 h-10 rounded-(--r-ctl) bg-primary text-on-primary text-[13px] font-bold pressable">{action}</button>
      )}
    </div>
  );
}

/* ——— 键帽 ——— */
export function Kbd({ children }: { children: React.ReactNode }) {
  return <span className="inline-flex items-center justify-center min-w-[22px] h-[22px] px-1.5 rounded-(--r-ctl) bg-s4 text-[11px] font-semibold text-on/85 elev-1">{children}</span>;
}

/* ——— Toast ——— */
export function ToastHost() {
  const { toasts } = useStore();
  return (
    <div className="absolute inset-x-0 z-[80] flex flex-col items-center gap-2 pointer-events-none px-6" style={{ bottom: "calc(var(--sab, 0px) + 96px)" }}>
      {toasts.map((t) =>
        t.line ? (
          <div
            key={t.id}
            className="a-toast pointer-events-auto relative flex items-center gap-2.5 max-w-full bg-s4/80 backdrop-blur-2xl rounded-[16px] pl-2 pr-3 py-2 elev-3 ring-1 ring-white/10"
          >
            <span
              className={`grid place-items-center size-9 rounded-[12px] shrink-0 ${
                t.line.region === "cn"
                  ? "bg-mint/15 text-mint"
                  : "bg-cyan/15 text-cyan"
              }`}
            >
              {t.line.region === "cn" ? <IBoltF size={17} /> : <IGlobe size={17} />}
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-on leading-tight">
                {t.line.region === "cn" ? "国内线路" : "国外线路"}
              </div>
              <div className="text-[11px] text-dim leading-tight mt-0.5 truncate">{t.line.host}</div>
            </div>
            <div className="ml-1.5 flex items-baseline gap-0.5 shrink-0 pl-2.5 border-l border-white/10">
              <span
                className={`text-[15px] font-bold tabular-nums ${
                  t.line.ms <= 0
                    ? "text-dim"
                    : t.line.ms < 500
                      ? "text-mint"
                      : t.line.ms < 1000
                        ? "text-amber"
                        : "text-danger"
                }`}
              >
                {t.line.ms > 0 ? t.line.ms : "—"}
              </span>
              {t.line.ms > 0 && <span className="text-[10px] font-semibold text-dim">ms</span>}
            </div>
          </div>
        ) : (
          <div key={t.id} className="a-toast pointer-events-auto flex items-center gap-2.5 max-w-full bg-s4/95 backdrop-blur-md rounded-(--r-sm) pl-3.5 pr-4 py-2.5 elev-3">
            {t.icon === "ok" && <ICheck size={16} className="text-mint shrink-0" />}
            {t.icon === "heart" && <IHeartF size={16} className="text-neon shrink-0" />}
            {t.icon === "star" && <IStarF size={16} className="text-amber shrink-0" />}
            {t.icon === "info" && <ISparkF size={15} className="text-cyan shrink-0" />}
            <span className="text-[13px] text-on truncate">{t.msg}</span>
          </div>
        ),
      )}
    </div>
  );
}

/* ——— 长按 ——— */
export function useLongPress(cb: (e: { clientX: number; clientY: number }) => void, ms = 480) {
  const timer = useRef<number | undefined>(undefined);
  const start = useRef({ x: 0, y: 0 });
  const fired = useRef(false);
  const clear = () => { window.clearTimeout(timer.current); };
  return {
    onPointerDown: (e: React.PointerEvent) => {
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      const { clientX, clientY } = e;
      timer.current = window.setTimeout(() => { fired.current = true; cb({ clientX, clientY }); }, ms);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (Math.abs(e.clientX - start.current.x) > 10 || Math.abs(e.clientY - start.current.y) > 10) clear();
    },
    onPointerUp: clear,
    onPointerLeave: clear,
    onClickCapture: (e: React.MouseEvent) => { if (fired.current) { e.stopPropagation(); e.preventDefault(); fired.current = false; } },
    onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); cb({ clientX: e.clientX, clientY: e.clientY }); },
  };
}

/* ——— 关闭按钮 ——— */
export function CloseBtn({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} className="w-8 h-8 rounded-full bg-s3/80 flex items-center justify-center text-mut pressable hover:text-on">
      <IClose size={16} />
    </button>
  );
}

/* ——— 图片（骨架 + 渐显，自动走本地解密协议） ——— */
/** 封面重试次数。
 *
 * 封面走本地协议 `/img` → 上游带 `auth_key` 的时效 URL → AES 解密，
 * 中间任何一跳抖动（并发抢带宽、CDN 限速、解密偶发失败）都会让这张图 502。
 * 原来一次失败就永久灰块，表现为「分类里只有一部分缩略图」。
 * 这里退避重试：400ms → 1.2s → 2.8s，三次都失败才认输。 */
/* 封面失败重试的退避间隔。
 *
 * Rust 侧 `load_image` 已经对「原图 → WebP 候选源」各重试一次，所以前端每多一次
 * 重试就是再打一轮上游。站点风控按 IP 计失败次数，退避太多反而更容易被限流
 * （表现是「用一阵子缩略图全灰、换网才好」），所以这里只留两次。
 */
const IMG_RETRY_DELAYS = [600, 2000];

/* `fit`：
 *  - `"cover"`（默认）铺满父容器并裁切，父容器必须自己有确定高度（`paddingTop` 或 `h-*`）；
 *  - `"natural"` 按图片**原始比例**排版，父容器由图片撑高、不需要预设高度。
 *    missav / thePorny 的原版就是这么排的：封面不裁切，也不留黑边。 */
export function Img({ src, alt = "", className = "", eager = false, raw = false, fit = "cover" }: {
  src: string; alt?: string; className?: string; eager?: boolean; raw?: boolean;
  fit?: "cover" | "natural";
}) {
  const [ok, setOk] = useState(false);
  const [err, setErr] = useState(false);
  /* 每次重试换一个 cache-buster：本地协议对成功结果有缓存，但对失败不缓存，
     加参数能绕开 WebView 自身的负缓存，确保真的重新请求。 */
  const [attempt, setAttempt] = useState(0);
  const base = raw ? src : cover(src);
  const url = attempt === 0 ? base : `${base}${base.includes("?") ? "&" : "?"}r=${attempt}`;
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  /* src 变了（切源/换页）就重置状态，否则沿用上一张图的失败态 */
  useEffect(() => { setOk(false); setErr(false); setAttempt(0); }, [base]);

  const onLoad = () => { setOk(true); setErr(false); };
  const onError = () => {
    if (attempt < IMG_RETRY_DELAYS.length) {
      const delay = IMG_RETRY_DELAYS[attempt];
      timer.current = window.setTimeout(() => setAttempt((n) => n + 1), delay);
    } else {
      setErr(true);
    }
  };
  const fade = `transition-opacity duration-300 ${ok ? "opacity-100" : "opacity-0"}`;

  if (fit === "natural") {
    /* 自然比例：图片按自身宽高比撑满容器宽度，父级不设固定高度。
     *
     * **加载中必须有占位高度。** `h-auto` 的图片在下载完成前高度是 0，如果外层
     * 也不给比例，整张卡会塌成一行标题——用户看到的就是「分类第一页十来张全都
     * 没有缩略图」，而图片其实在后台正常返回。所以未加载时外层顶一个 16:9 的
     * 占位框，`onLoad` 之后才交给图片自己的比例。
     * （顺带：有了真实高度，`loading="lazy"` 才能正常判断可见性。） */
    const placeholder = !ok;
    return (
      <div className={`relative w-full overflow-hidden ${className}`}
        style={placeholder ? { aspectRatio: "16 / 9" } : undefined}>
        {!base ? <div className="absolute inset-0 bg-s3" /> : (
          <img src={url} alt={alt} loading={eager ? "eager" : "lazy"}
            onLoad={onLoad} onError={onError}
            className={`block w-full h-auto ${fade}`} draggable={false} />
        )}
        {placeholder && <div className="absolute inset-0 shimmer" />}
        {err && <div className="absolute inset-0 bg-s3" />}
      </div>
    );
  }

  return (
    <div className={`absolute inset-0 overflow-hidden ${className}`}>
      {!ok && !err && <div className="absolute inset-0 shimmer" />}
      {err && <div className="absolute inset-0 bg-s3" />}
      {!base ? null : (
        <img src={url} alt={alt} loading={eager ? "eager" : "lazy"}
          onLoad={onLoad} onError={onError}
          className={`absolute inset-0 w-full h-full object-cover ${fade}`} draggable={false} />
      )}
    </div>
  );
}
/* ——— 右侧停靠面板（桌面评论/选集） ——— */
export function DockPanel({ open, onClose, children, width = 372 }: {
  open: boolean; onClose: () => void; children: React.ReactNode; width?: number;
}) {
  const [render, setRender] = useState(open);
  useEffect(() => {
    if (open) setRender(true);
    else { const t = window.setTimeout(() => setRender(false), 230); return () => window.clearTimeout(t); }
  }, [open]);
  if (!render) return null;
  return (
    <div className="absolute inset-0 z-40 pointer-events-none">
      <div className={`absolute inset-0 bg-black/35 pointer-events-auto ${open ? "a-fade" : "opacity-0 transition-opacity duration-200"}`} onClick={onClose} />
      <div className={`desktop-dock absolute right-0 top-0 bottom-0 pointer-events-auto flex flex-col ${open ? "a-panel-in" : "a-panel-out"}`}
        role="dialog" aria-label="侧边面板" style={{ width, maxWidth: "88%" }}>
        {children}
      </div>
    </div>
  );
}