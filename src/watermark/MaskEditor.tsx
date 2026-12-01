import { useEffect, useRef, useState } from "react";
import type { Rect } from "./types";

/* 遮罩框选层：叠在 VideoSurface(owned) 的画面上。
 * 坐标换算考虑 object-contain 的黑边，存储为视频像素归一化坐标（与显示尺寸无关）。 */

type Props = {
  videoSize: { w: number; h: number } | null;
  rects: Rect[];
  /** 运行时实际生效的区域（检测/跟踪结果），只描边 */
  active: Rect[];
  editing: boolean;
  selected: number;
  onSelect: (i: number) => void;
  onAdd: (r: Rect) => void;
  showActive: boolean;
};

function contentBox(cw: number, ch: number, vw: number, vh: number) {
  const s = Math.min(cw / vw, ch / vh);
  const w = vw * s, h = vh * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

export default function MaskEditor({ videoSize, rects, active, editing, selected, onSelect, onAdd, showActive }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  if (!videoSize || !size.w || !size.h) return <div ref={ref} className="absolute inset-0 pointer-events-none" />;
  const box = contentBox(size.w, size.h, videoSize.w, videoSize.h);
  const toNorm = (cx: number, cy: number) => ({
    x: Math.min(1, Math.max(0, (cx - box.x) / box.w)),
    y: Math.min(1, Math.max(0, (cy - box.y) / box.h)),
  });
  const toPx = (r: Rect) => ({ left: box.x + r.x * box.w, top: box.y + r.y * box.h, width: r.w * box.w, height: r.h * box.h });
  const local = (e: React.PointerEvent) => {
    const b = ref.current!.getBoundingClientRect();
    return toNorm(e.clientX - b.left, e.clientY - b.top);
  };

  return (
    <div ref={ref} className={`absolute inset-0 ${editing ? "cursor-crosshair touch-none" : "pointer-events-none"}`}
      onPointerDown={editing ? (e) => {
        if ((e.target as HTMLElement).dataset.wmRect) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        const p = local(e);
        setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
      } : undefined}
      onPointerMove={editing && drag ? (e) => { const p = local(e); setDrag({ ...drag, x1: p.x, y1: p.y }); } : undefined}
      onPointerUp={editing && drag ? () => {
        const r = { x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) };
        setDrag(null);
        if (r.w * box.w >= 6 && r.h * box.h >= 6) onAdd(r);
      } : undefined}
      onPointerCancel={() => setDrag(null)}>
      {editing && rects.map((r, i) => (
        <button key={i} type="button" data-wm-rect="1" aria-label={`区域 ${i + 1}`}
          onPointerDown={(e) => { e.stopPropagation(); onSelect(i); }}
          className={`absolute border-2 ${i === selected ? "border-primary bg-primary/15" : "border-white/80 bg-white/10"}`}
          style={toPx(r)}>
          <span className="absolute -top-4 left-0 text-[10px] leading-none px-1 rounded bg-black/70 text-white">{i + 1}</span>
        </button>
      ))}
      {showActive && !editing && active.map((r, i) => (
        <div key={i} className="absolute border border-dashed border-emerald-400/90" style={toPx(r)} />
      ))}
      {drag && (
        <div className="absolute border-2 border-dashed border-primary bg-primary/10"
          style={toPx({ x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) })} />
      )}
    </div>
  );
}
