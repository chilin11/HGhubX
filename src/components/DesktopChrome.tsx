import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore, type Tab } from "../store";
import { APP_VERSION } from "../api";
import { Avatar } from "./ui";
import {
  IClose, IGrid, IGridF, IHome, IHomeF, IMinus, IMoon, IRestore, ISearch, ISettings, ISidebar,
  ISquare, ISun, ITrophy, IUser, IUserF, Logo,
} from "../icons";

const appWindow = () => {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
};

export function DesktopTitleBar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { theme, setTheme, setTab, platform } = useStore();
  const [maxed, setMaxed] = useState(false);
  /* macOS 原生全屏：红绿灯被系统隐藏，标题栏左侧 84px 让位要收回（见 index.css） */
  const [nativeFs, setNativeFs] = useState(false);

  useEffect(() => {
    let un: (() => void) | undefined;
    const win = appWindow();
    if (!win) return;
    const sync = () => {
      win.isMaximized().then(setMaxed).catch(() => {});
      win.isFullscreen().then(setNativeFs).catch(() => {});
    };
    sync();
    win.onResized(sync)
      .then((f: () => void) => { un = f; }).catch(() => {});
    return () => { un?.(); };
  }, []);

  return (
    <header className={`win-titlebar ${nativeFs ? "is-native-fs" : ""}`} data-tauri-drag-region
      onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest("button")) appWindow()?.toggleMaximize().catch(() => {}); }}>
      <div className="win-wordmark" data-tauri-drag-region>
        <Logo size={24} />
        <span>HG<span className="win-wordmark-light">hub</span>X</span>
      </div>
      <button className="win-caption-tool" title={collapsed ? "展开侧栏" : "收起侧栏"} aria-label={collapsed ? "展开侧栏" : "收起侧栏"} onClick={onToggle}>
        <ISidebar size={17} strokeWidth={1.7} />
      </button>
      <div className="win-drag-region" data-tauri-drag-region />
      <button className="win-caption-tool" title={`切换外观 (当前${theme === "dark" ? "深色" : "浅色"})`} aria-label="切换外观" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
        {theme === "dark" ? <ISun size={17} strokeWidth={1.7} /> : <IMoon size={17} strokeWidth={1.7} />}
      </button>
      <button className="win-caption-tool" title="搜索 (快捷键 /)" aria-label="搜索" onClick={() => setTab("search")}>
        <ISearch size={17} strokeWidth={1.7} />
      </button>
      {/* macOS 用系统自带的红绿灯（titleBarStyle: Overlay），不画自绘按钮 */}
      {platform !== "macos" && (
        <div className="win-caption-buttons">
          <button title="最小化" aria-label="最小化" onClick={() => appWindow()?.minimize().catch(() => {})}><IMinus size={15} strokeWidth={1.5} /></button>
          <button title={maxed ? "还原" : "最大化"} aria-label={maxed ? "还原" : "最大化"} onClick={() => appWindow()?.toggleMaximize().catch(() => {})}>
            {maxed ? <IRestore size={14} strokeWidth={1.5} /> : <ISquare size={14} strokeWidth={1.5} />}
          </button>
          <button className="win-close" title="关闭" aria-label="关闭" onClick={() => appWindow()?.close().catch(() => {})}><IClose size={16} strokeWidth={1.5} /></button>
        </div>
      )}
    </header>
  );
}

export function DesktopRail({ collapsed }: { collapsed: boolean }) {
  const { tab, setTab, user, setLoginOpen, push, platform, stack } = useStore();
  /* 从侧栏进入的栈页（排行榜 / 设置）接管高亮，否则「我的」会一直亮着，看起来不像独立页面 */
  const top = stack[stack.length - 1];
  const railPage: "ranks" | "settings" | null =
    top?.kind === "settings" ? "settings" : top?.kind === "ranks" ? "ranks" : null;
  const onTab = (key: Tab | "search") => !railPage && tab === key;
  const items: { key: Tab; label: string; shortcut?: string; Icon: typeof IHome; Filled: typeof IHomeF }[] = [
    { key: "home", label: "首页", shortcut: "1", Icon: IHome, Filled: IHomeF },
    { key: "category", label: "分类", shortcut: "3", Icon: IGrid, Filled: IGridF },
    { key: "profile", label: "我的", shortcut: "4", Icon: IUser, Filled: IUserF },
  ];
  return (
    <nav className={`win-sidebar ${collapsed ? "is-compact" : ""}`} aria-label="主导航">
      <div className="win-sidebar-inner">
        <button className={`win-search-launch ${onTab("search") ? "is-selected" : ""}`}
          onClick={() => setTab("search")}
          title="搜索你感兴趣的 (快捷键 /)"
          aria-label="搜索"
          aria-current={onTab("search") ? "page" : undefined}>
          <ISearch size={19} strokeWidth={1.7} />
          <span className="win-nav-copy">搜索你感兴趣的</span>
          <kbd className="win-nav-key" title="快捷键 /">/</kbd>
        </button>
        <div className="win-nav-items">
          {items.map(({ key, label, shortcut, Icon, Filled }) => {
            const active = onTab(key);
            return (
              <button key={key}
                aria-current={active ? "page" : undefined}
                aria-label={label}
                title={collapsed ? `${label}${shortcut ? ` (快捷键 ${shortcut})` : ""}` : (shortcut ? `快捷键 ${shortcut}` : undefined)}
                className={`win-nav-item ${active ? "is-selected" : ""}`}
                onClick={() => setTab(key)}>
                <span className="win-nav-symbol">{active ? <Filled size={21} /> : <Icon size={21} strokeWidth={1.7} />}</span>
                <span className="win-nav-copy">{label}</span>
                {shortcut && !collapsed && <kbd className="win-nav-key" title={`快捷键 ${shortcut}`}>{shortcut}</kbd>}
              </button>
            );
          })}
          <button className={`win-nav-item ${railPage === "ranks" ? "is-selected" : ""}`}
            aria-current={railPage === "ranks" ? "page" : undefined}
            aria-label="排行榜"
            title={collapsed ? "排行榜" : undefined}
            onClick={() => { if (railPage !== "ranks") push({ kind: "ranks" }); }}>
            <span className="win-nav-symbol"><ITrophy size={21} strokeWidth={1.7} /></span>
            <span className="win-nav-copy">排行榜</span>
          </button>
          <button className={`win-nav-item ${railPage === "settings" ? "is-selected" : ""}`}
            aria-current={railPage === "settings" ? "page" : undefined}
            aria-label="设置"
            title={collapsed ? "设置" : undefined}
            onClick={() => { if (railPage !== "settings") push({ kind: "settings" }); }}>
            <span className="win-nav-symbol"><ISettings size={21} strokeWidth={1.7} /></span>
            <span className="win-nav-copy">设置</span>
          </button>
        </div>
        <div className="win-sidebar-bottom">
          <button className="win-account"
            aria-label={user?.nickname ? `个人中心: ${user.nickname}` : "登录 HGhubX"}
            title={user?.nickname ? `个人中心: ${user.nickname}` : "登录 HGhubX"}
            onClick={() => { setTab("profile"); if (!user) setLoginOpen(true); }}>
            <Avatar size={34} hue={220} name={user?.nickname} icon={user ? undefined : <IUser size={17} />} />
            <span className="win-account-copy">
              <strong>{user?.nickname || "登录 HGhubX"}</strong>
              <small>{user ? "你的精彩，都在这里" : "留住每一次心动"}</small>
            </span>
          </button>
          <span className="win-sidebar-version">HGhubX for {platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} {APP_VERSION}</span>
        </div>
      </div>
    </nav>
  );
}