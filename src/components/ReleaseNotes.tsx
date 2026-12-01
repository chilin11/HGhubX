import React from "react";

/* 更新说明轻量排版：# / ## 标题、段落、有序/无序列表（可嵌套一层）、**粗体**。
   链接只显示文字、不可点；不引入 Markdown 依赖，逐行解析，渲染全部走 React 文本节点（不注入 HTML）。 */

type Block =
  | { t: "h"; level: number; text: string }
  | { t: "p"; text: string }
  | { t: "list"; ordered: boolean; items: { text: string; sub: { ordered: boolean; items: string[] } | null }[] };

/** 行内：去掉链接地址只留文字，`**粗体**` 转粗体，其余原样 */
function Inline({ text }: { text: string }) {
  const plain = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
  const parts = plain.split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("**") && p.endsWith("**") && p.length > 4
          ? <b key={i} className="font-semibold text-on">{p.slice(2, -2)}</b>
          : <React.Fragment key={i}>{p}</React.Fragment>,
      )}
    </>
  );
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

export function parseNotes(src: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) { out.push({ t: "p", text: para.join(" ") }); para = []; }
  };
  for (const raw of src.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) { flush(); continue; }
    const h = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    if (h) { flush(); out.push({ t: "h", level: h[1].length, text: h[2] }); continue; }
    const m = LIST.exec(line);
    if (m) {
      flush();
      const indent = m[1].replace(/\t/g, "  ").length;
      const ordered = /\d/.test(m[2]);
      const last = out[out.length - 1];
      if (indent >= 2 && last && last.t === "list" && last.items.length) {
        const parent = last.items[last.items.length - 1];
        if (!parent.sub) parent.sub = { ordered, items: [] };
        parent.sub.items.push(m[3]);
      } else if (last && last.t === "list" && last.ordered === ordered) {
        last.items.push({ text: m[3], sub: null });
      } else {
        out.push({ t: "list", ordered, items: [{ text: m[3], sub: null }] });
      }
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return out;
}

export default function ReleaseNotes({ text }: { text: string }) {
  const blocks = parseNotes(text);
  return (
    <div className="release-notes text-[11.5px] text-mut leading-relaxed space-y-2">
      {blocks.map((b, i) => {
        if (b.t === "h") return <div key={i} className="text-[13px] font-bold text-on mt-1">{<Inline text={b.text} />}</div>;
        if (b.t === "p") return <p key={i}><Inline text={b.text} /></p>;
        const L = b.ordered ? "ol" : "ul";
        return (
          <L key={i} className={`${b.ordered ? "list-decimal" : "list-disc"} pl-5 space-y-1`}>
            {b.items.map((it, j) => (
              <li key={j}>
                <Inline text={it.text} />
                {it.sub && (
                  it.sub.ordered
                    ? <ol className="list-decimal pl-5 mt-1 space-y-0.5">{it.sub.items.map((x, k) => <li key={k}><Inline text={x} /></li>)}</ol>
                    : <ul className="list-disc pl-5 mt-1 space-y-0.5">{it.sub.items.map((x, k) => <li key={k}><Inline text={x} /></li>)}</ul>
                )}
              </li>
            ))}
          </L>
        );
      })}
    </div>
  );
}
