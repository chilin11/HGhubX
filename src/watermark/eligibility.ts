import type { SourceKind } from "./types";

/** 唯一的资格判定入口（设计 §1）。
 * 只有用户经系统文件选择器亲自选中的本地文件（owned）可处理；上游片源一律禁用，
 * 不提供开关、不提供遮罩编辑入口。来源类别由打开路径决定，不从 URL 推断。 */
export function watermarkEligible(sourceKind: SourceKind | undefined): boolean {
  return sourceKind === "owned";
}

/** owned 素材只接受 blob: 地址（由 File 生成，与页面同源，画布不会被污染）。
 * 这是第二道闸：即便上层误把上游地址标成 owned，也不会走处理路径。 */
export function ownedUrlAllowed(url: string): boolean {
  return url.startsWith("blob:");
}
