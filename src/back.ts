/** 全局返回处理栈：面板、弹层等临时层按打开顺序入栈，系统返回每次只消费栈顶一层。
 *
 * 以前是单槽位：首页 Feed 与栈内 Feed 共用，一方 cleanup 会把另一方清掉。
 * 现在 `pushBack` 返回注销函数，只移除自己那一项。 */
type Handler = () => boolean;

const stack: { id: number; fn: Handler }[] = [];
let seq = 0;

/** 注册一层返回处理；返回注销函数（多次调用安全）。 */
export function pushBack(fn: Handler): () => void {
  const id = ++seq;
  stack.push({ id, fn });
  return () => {
    const i = stack.findIndex((x) => x.id === id);
    if (i >= 0) stack.splice(i, 1);
  };
}

/** 兼容旧调用：传 null 不做任何事（各自的注销函数负责移除）。 */
export function setBackHandler(h: Handler | null): () => void {
  return h ? pushBack(h) : () => {};
}

/** 返回 true 表示已被消费（不再退栈）。只调用栈顶；栈顶未消费则继续往下。 */
export function runBack(): boolean {
  for (let i = stack.length - 1; i >= 0; i--) {
    try {
      if (stack[i].fn()) return true;
    } catch {
      /* 单个处理器异常不能卡死返回键 */
    }
  }
  return false;
}

/** 优先守卫：播放控件锁定、沉浸全屏这类「先于弹层处理」的状态。
 *  系统返回先问守卫，守卫不消费才轮到全屏、弹层、页面栈。 */
const guards: { id: number; fn: Handler }[] = [];
export function pushBackGuard(fn: Handler): () => void {
  const id = ++seq;
  guards.push({ id, fn });
  return () => {
    const i = guards.findIndex((x) => x.id === id);
    if (i >= 0) guards.splice(i, 1);
  };
}
export function runBackGuard(): boolean {
  for (let i = guards.length - 1; i >= 0; i--) {
    try { if (guards[i].fn()) return true; } catch { /* ignore */ }
  }
  return false;
}

/** 仅供测试：当前栈深度。 */
export const backDepth = () => stack.length;
