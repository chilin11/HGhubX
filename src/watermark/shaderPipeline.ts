import type { Rect } from "./types";
import { MAX_RECTS } from "./types";

/* L0：WebView 内 WebGL2 着色器处理（设计 §4.2）。
 * 这是 GPU 片元着色器，不是 NPU。整帧经画布显示，只有 ROI 内做填充：
 *   - 填充：矩形四边外侧取样，按距离平方反比插值（与 ffmpeg delogo 同类的边界插值），单遍；
 *   - 羽化：ROI 内侧 featherPx 宽的过渡带与原画混合；
 *   - 时域：与上一帧输出按差异自适应混合，抑制闪烁；差异大时立即跟随，避免拖影。
 * 视频纹理不翻转：纹理第 0 行 = 画面顶部，ROI 归一化坐标原点在左上，与 MaskSpec 一致。 */

const VS = `#version 300 es
const vec2 P[3] = vec2[3](vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0));
out vec2 vUv;
void main(){ vec2 p = P[gl_VertexID]; vUv = vec2(p.x*0.5+0.5, 0.5-p.y*0.5); gl_Position = vec4(p,0.0,1.0); }`;

const FS_COMPOSITE = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uVideo;
uniform sampler2D uPrev;
uniform int uCount;
uniform vec4 uRects[${MAX_RECTS}];
uniform vec2 uTexel;
uniform float uFeather;
uniform float uMargin;
uniform int uTemporal;
uniform float uKMin;
out vec4 outColor;
vec3 tap(vec2 uv){ return texture(uVideo, clamp(uv, vec2(0.0), vec2(1.0))).rgb; }
vec3 side(vec2 b, vec2 a){ return (tap(b) + tap(b + a) + tap(b - a) + tap(b + 2.0*a) + tap(b - 2.0*a)) * 0.2; }
void main(){
  vec3 src = texture(uVideo, vUv).rgb;
  vec3 col = src;
  for (int i = 0; i < ${MAX_RECTS}; i++) {
    if (i >= uCount) break;
    vec4 r = uRects[i];
    if (vUv.x < r.x || vUv.x > r.z || vUv.y < r.y || vUv.y > r.w) continue;
    vec2 px = vUv / uTexel, r0 = r.xy / uTexel, r1 = r.zw / uTexel;
    float m = uMargin;
    float dL = px.x - r0.x + m, dR = r1.x - px.x + m, dT = px.y - r0.y + m, dB = r1.y - px.y + m;
    vec2 ay = vec2(0.0, 1.5 * uTexel.y), ax = vec2(1.5 * uTexel.x, 0.0);
    float xl = r.x - m * uTexel.x, xr = r.z + m * uTexel.x, yt = r.y - m * uTexel.y, yb = r.w + m * uTexel.y;
    vec3 acc = vec3(0.0); float ws = 0.0, w;
    if (xl >= 0.0) { w = 1.0 / (dL * dL); acc += w * side(vec2(xl, vUv.y), ay); ws += w; }
    if (xr <= 1.0) { w = 1.0 / (dR * dR); acc += w * side(vec2(xr, vUv.y), ay); ws += w; }
    if (yt >= 0.0) { w = 1.0 / (dT * dT); acc += w * side(vec2(vUv.x, yt), ax); ws += w; }
    if (yb <= 1.0) { w = 1.0 / (dB * dB); acc += w * side(vec2(vUv.x, yb), ax); ws += w; }
    if (ws <= 0.0) continue;
    vec3 fill = acc / ws;
    if (uTemporal == 1) {
      vec3 prev = texture(uPrev, vec2(vUv.x, 1.0 - vUv.y)).rgb;
      float k = mix(uKMin, 1.0, clamp(length(fill - prev) * 6.0, 0.0, 1.0));
      fill = mix(prev, fill, k);
    }
    float din = min(min(px.x - r0.x, r1.x - px.x), min(px.y - r0.y, r1.y - px.y));
    float a = uFeather > 0.0 ? clamp(din / uFeather, 0.0, 1.0) : 1.0;
    col = mix(src, fill, a);
    break;
  }
  outColor = vec4(col, 1.0);
}`;

const FS_BLIT = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
out vec4 outColor;
void main(){ outColor = vec4(texture(uTex, vec2(vUv.x, 1.0 - vUv.y)).rgb, 1.0); }`;

/* 区域降采样为亮度：3×3 盒式滤波，回读第 0 行 = 区域顶部。 */
const FS_PROBE = `#version 300 es
precision highp float;
uniform sampler2D uVideo;
uniform vec4 uSrc;
uniform vec2 uDstOrigin;
uniform vec2 uDstSize;
out vec4 outColor;
void main(){
  vec2 f = (gl_FragCoord.xy - uDstOrigin) / uDstSize;
  vec2 uv = uSrc.xy + f * uSrc.zw;
  vec2 st = uSrc.zw / uDstSize / 3.0;
  vec3 acc = vec3(0.0);
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) acc += texture(uVideo, clamp(uv + vec2(float(i), float(j)) * st, vec2(0.0), vec2(1.0))).rgb;
  float l = dot(acc / 9.0, vec3(0.299, 0.587, 0.114));
  outColor = vec4(l, l, l, 1.0);
}`;

type Prog = { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> };
type Target = { fb: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number };

export type RenderOptions = { dilatePx: number; featherPx: number; temporal: boolean };

export class WatermarkPipeline {
  private gl: WebGL2RenderingContext;
  private composite: Prog;
  private blit: Prog;
  private probeProg: Prog;
  private vao: WebGLVertexArrayObject;
  private video: WebGLTexture;
  private vw = 0;
  private vh = 0;
  private ping: Target[] = [];
  private cur = 0;
  private hasPrev = false;
  private probeTarget: Target | null = null;
  private lostFlag = false;
  private lostCb: (() => void) | null = null;
  /* 上下文丢失时立即通知调用方：暂停中不会再有帧回调，不能等下一帧才发现，
     否则丢失后的空白画布会一直盖住原视频。 */
  private onLost = (e: Event) => {
    e.preventDefault();
    if (this.lostFlag) return;
    this.lostFlag = true;
    this.lostCb?.();
  };

  /** WebGL2 不可用时返回 null，调用方直通并上报 webgl2_unavailable。
   *  onLost：上下文丢失时同步回调（来自 webglcontextlost 事件）。主动 dispose() 不会触发。 */
  static create(canvas: HTMLCanvasElement, onLost?: () => void): WatermarkPipeline | null {
    const gl = canvas.getContext("webgl2", {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: "low-power",
    });
    if (!gl) return null;
    try {
      const p = new WatermarkPipeline(canvas, gl);
      p.lostCb = onLost ?? null;
      return p;
    } catch { return null; }
  }

  private constructor(private canvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.composite = this.program(FS_COMPOSITE, ["uVideo", "uPrev", "uCount", "uRects", "uTexel", "uFeather", "uMargin", "uTemporal", "uKMin"]);
    this.blit = this.program(FS_BLIT, ["uTex"]);
    this.probeProg = this.program(FS_PROBE, ["uVideo", "uSrc", "uDstOrigin", "uDstSize"]);
    const vao = gl.createVertexArray();
    const tex = gl.createTexture();
    if (!vao || !tex) throw new Error("gl alloc");
    this.vao = vao;
    this.video = tex;
    this.initTex(tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    canvas.addEventListener("webglcontextlost", this.onLost);
  }

  get lost() { return this.lostFlag || this.gl.isContextLost(); }

  private initTex(t: WebGLTexture) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private program(fs: string, names: string[]): Prog {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type);
      if (!s) throw new Error("shader alloc");
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(s) || "compile failed"}`);
      return s;
    };
    const p = gl.createProgram();
    if (!p) throw new Error("program alloc");
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(p) || "failed"}`);
    const u: Prog["u"] = {};
    for (const n of names) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  private target(t: Target | null, w: number, h: number): Target {
    const gl = this.gl;
    if (t && t.w === w && t.h === h) return t;
    if (t) { gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.tex); }
    const tex = gl.createTexture();
    const fb = gl.createFramebuffer();
    if (!tex || !fb) throw new Error("fbo alloc");
    this.initTex(tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error("fbo incomplete");
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fb, tex, w, h };
  }

  /** 每帧一次：把当前帧传入 GPU 纹理（Chromium 对 <video> 走 GPU 内拷贝）。 */
  upload(src: TexImageSource, w: number, h: number) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.video);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    if (w !== this.vw || h !== this.vh) { this.vw = w; this.vh = h; this.hasPrev = false; }
  }

  /** 输出尺寸：不超过视频分辨率，也不超过显示所需像素（省带宽）。 */
  setOutputSize(w: number, h: number) {
    const c = this.canvas;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; this.hasPrev = false; }
  }

  resetTemporal() { this.hasPrev = false; }

  render(rects: Rect[], o: RenderOptions) {
    const gl = this.gl;
    if (!this.vw || !this.vh) return;
    const W = this.canvas.width, H = this.canvas.height;
    const pad = o.dilatePx + o.featherPx;
    const data = new Float32Array(MAX_RECTS * 4);
    const list = rects.slice(0, MAX_RECTS);
    list.forEach((r, i) => {
      data[i * 4] = Math.max(0, r.x - pad / this.vw);
      data[i * 4 + 1] = Math.max(0, r.y - pad / this.vh);
      data[i * 4 + 2] = Math.min(1, r.x + r.w + pad / this.vw);
      data[i * 4 + 3] = Math.min(1, r.y + r.h + pad / this.vh);
    });
    const temporal = o.temporal && list.length > 0;
    let dst: Target | null = null;
    if (temporal) {
      this.ping[0] = this.target(this.ping[0] ?? null, W, H);
      this.ping[1] = this.target(this.ping[1] ?? null, W, H);
      dst = this.ping[this.cur];
    } else if (this.ping.length) {
      for (const t of this.ping) { gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.tex); }
      this.ping = [];
      this.hasPrev = false;
    }
    const { p, u } = this.composite;
    gl.useProgram(p);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.video);
    gl.uniform1i(u.uVideo, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, temporal ? this.ping[1 - this.cur].tex : null);
    gl.uniform1i(u.uPrev, 1);
    gl.uniform1i(u.uCount, list.length);
    gl.uniform4fv(u.uRects, data);
    gl.uniform2f(u.uTexel, 1 / this.vw, 1 / this.vh);
    gl.uniform1f(u.uFeather, Math.max(0, o.featherPx));
    gl.uniform1f(u.uMargin, 1.0);
    gl.uniform1i(u.uTemporal, temporal && this.hasPrev ? 1 : 0);
    gl.uniform1f(u.uKMin, 0.35);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst ? dst.fb : null);
    gl.viewport(0, 0, W, H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (dst) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(this.blit.p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, dst.tex);
      gl.uniform1i(this.blit.u.uTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.cur = 1 - this.cur;
      this.hasPrev = true;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** 把若干区域降采样成 tileW×tileH 亮度图并同步回读（小图，几十 KB 以内）。
   * 必须在 upload 之后、同一帧内调用。返回每个区域的亮度（0–255，行优先，第 0 行为区域顶部）。 */
  probe(regions: { rect: Rect; w: number; h: number }[]): Uint8Array[] {
    const gl = this.gl;
    if (!regions.length || !this.vw) return [];
    const totalW = regions.reduce((s, r) => s + r.w, 0);
    const maxH = regions.reduce((s, r) => Math.max(s, r.h), 0);
    const needW = Math.max(64, 1 << Math.ceil(Math.log2(totalW))), needH = Math.max(64, 1 << Math.ceil(Math.log2(maxH)));
    let t = this.probeTarget;
    if (!t || t.w < totalW || t.h < maxH) {
      t = this.target(t, Math.max(needW, t?.w ?? 0), Math.max(needH, t?.h ?? 0));
      this.probeTarget = t;
    }
    const { p, u } = this.probeProg;
    gl.useProgram(p);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.video);
    gl.uniform1i(u.uVideo, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.enable(gl.SCISSOR_TEST);
    let x = 0;
    for (const r of regions) {
      gl.viewport(x, 0, r.w, r.h);
      gl.scissor(x, 0, r.w, r.h);
      gl.uniform4f(u.uSrc, r.rect.x, r.rect.y, r.rect.w, r.rect.h);
      gl.uniform2f(u.uDstOrigin, x, 0);
      gl.uniform2f(u.uDstSize, r.w, r.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      x += r.w;
    }
    gl.disable(gl.SCISSOR_TEST);
    const buf = new Uint8Array(totalW * maxH * 4);
    gl.readPixels(0, 0, totalW, maxH, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const out: Uint8Array[] = [];
    x = 0;
    for (const r of regions) {
      const lum = new Uint8Array(r.w * r.h);
      for (let yy = 0; yy < r.h; yy++) for (let xx = 0; xx < r.w; xx++) lum[yy * r.w + xx] = buf[(yy * totalW + x + xx) * 4];
      out.push(lum);
      x += r.w;
    }
    return out;
  }

  /** 读取刚画到画布上的像素（RGBA，第 0 行为画面底部）。仅供回归检查用，必须与 render 同一任务内调用。 */
  readOutputPixels(): Uint8Array {
    const gl = this.gl;
    const out = new Uint8Array(this.canvas.width * this.canvas.height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, this.canvas.width, this.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  }

  dispose() {
    const gl = this.gl;
    this.lostCb = null;
    this.canvas.removeEventListener("webglcontextlost", this.onLost);
    if (gl.isContextLost()) return;
    for (const t of this.ping) { gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.tex); }
    if (this.probeTarget) { gl.deleteFramebuffer(this.probeTarget.fb); gl.deleteTexture(this.probeTarget.tex); }
    gl.deleteTexture(this.video);
    gl.deleteVertexArray(this.vao);
    for (const pr of [this.composite, this.blit, this.probeProg]) gl.deleteProgram(pr.p);
    // 主动释放 GPU 上下文，功能关闭即零开销
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
