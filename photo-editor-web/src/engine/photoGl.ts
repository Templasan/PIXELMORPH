import { ADJUSTMENTS_SKSL } from '../domain/color/colorAdjustments';
import { RETRO_EFFECTS_SKSL } from '../domain/effects/retroEffects';
import { blendModeAt, BLEND_MODES } from '../domain/effects/doubleExposure';
import { invertMat3, type Mat3 } from '../domain/geometry/homography';
import { adjustmentUniforms, perspectiveMatrixOf, retroUniformsOf } from '../domain/adjustments';
import type { Adjustments } from '../domain/adjustments';
import { skslToGlsl } from './sksl';
import { t } from '../i18n';

/** A second picture blended over the photo (double exposure, a gallery overlay). */
export interface BlendImage {
  image: TexImageSource & { width: number; height: number };
  /** BLEND_MODES index. */
  blend: number;
  /** 0..1 */
  opacity: number;
}

export interface PhotoPassInput {
  adjustments: Adjustments;
  /** The "Ajustes de cor" layer: hidden shows the photo without its colour work. */
  adjustmentsVisible: boolean;
  /** The photo's rect in scene units (domain/sceneSize.ts). */
  units: { w: number; h: number };
  blends: BlendImage[];
}

const VERTEX = `#version 300 es
in vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }`;

/** Blends `top` (cover-fitted over the rect) onto `image` like Skia's blend modes + opacity. */
const BLEND_FS = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform sampler2D top;
uniform vec4 topUv;
uniform float mode;
uniform float opacity;
uniform vec2 uPx;
out vec4 fragColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uPx;
  vec4 b = texture(image, uv);
  vec4 t = texture(top, topUv.xy + uv * topUv.zw);
  vec3 bc = b.a > 0.0 ? b.rgb / b.a : vec3(0.0);
  vec3 tc = t.a > 0.0 ? t.rgb / t.a : vec3(0.0);
  vec3 m;
  if (mode < 0.5) m = bc * tc;
  else if (mode < 1.5) m = 1.0 - (1.0 - bc) * (1.0 - tc);
  else m = mix(2.0 * bc * tc, 1.0 - 2.0 * (1.0 - bc) * (1.0 - tc), step(0.5, bc));
  float k = opacity * t.a;
  fragColor = vec4(mix(bc, m, k) * b.a, b.a);
}`;

/** Draws `image` through a projective matrix (output units -> source units); outside is clear. */
const WARP_FS = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform mat3 inv;
uniform vec2 uUnits;
uniform vec2 uPx;
uniform vec3 uTile; // this draw's top-left in the output (px, y down) and its height
out vec4 fragColor;
void main() {
  vec2 fc = vec2(uTile.x + gl_FragCoord.x, uTile.y + uTile.z - gl_FragCoord.y);
  vec3 q = inv * vec3(fc * uUnits / uPx, 1.0);
  vec2 uv = q.xy / q.z / uUnits;
  if (q.z <= 0.0 || uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) fragColor = vec4(0.0);
  else fragColor = texture(image, uv);
}`;

/**
 * The canvas a pass can draw into is capped by the browser (a 6144×8192 one came out 4988×6651 on
 * the Poco, scaled down without a word). Textures are not: the passes run at full size and the
 * last one is copied out in pieces this big.
 */
const TILE = 4096;

interface Program {
  program: WebGLProgram;
  uniforms: Map<string, WebGLUniformLocation | null>;
}

/**
 * The photo's GPU passes: colour adjustments -> retro/overlay textures -> blended pictures ->
 * perspective. Everything else (rotation, mirror, layers, frame) is drawn by engine/scene.ts on
 * a 2D canvas on top of this one's picture. Preview and export each own one: the preview's runs
 * on the light copy, the export's on the original.
 */
export class PhotoGl {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private adjust: Program;
  private retro: Program;
  private blend: Program;
  private warp: Program;
  private source: WebGLTexture | null = null;
  private out = { w: 0, h: 0 };
  /** The last render's result before the perspective pass, and that pass's inputs. */
  private last: { tex: WebGLTexture; inv: Mat3; units: [number, number] } | null = null;
  private targets: { tex: WebGLTexture; fbo: WebGLFramebuffer }[] = [];
  private blendTextures = new Map<object, WebGLTexture>();

  constructor() {
    this.canvas = document.createElement('canvas');
    const gl = this.canvas.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error(t('WebGL2 indisponível'));
    this.gl = gl;
    this.adjust = this.compile(skslToGlsl(ADJUSTMENTS_SKSL));
    this.retro = this.compile(skslToGlsl(RETRO_EFFECTS_SKSL));
    this.blend = this.compile(BLEND_FS);
    this.warp = this.compile(WARP_FS);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  /** Largest picture side this GPU takes (the export scales a bigger original down to it). */
  get maxSize(): number {
    return this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
  }

  /**
   * The photo the passes read. Mipmapped for the preview, so a smaller output samples it cleanly;
   * the export draws at full size and skips them (a third more memory and upload time).
   */
  setSource(image: TexImageSource, mipmaps = true) {
    if (this.source) this.gl.deleteTexture(this.source);
    this.source = this.texture(image, mipmaps);
  }

  /**
   * The size the passes draw at. The preview asks for what the screen shows (a fraction of the
   * light copy: every pass costs per output pixel), the export for the full picture.
   */
  setOutput(w: number, h: number) {
    if (w === this.out.w && h === this.out.h) return;
    const gl = this.gl;
    this.out = { w, h };
    for (const t of this.targets) {
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fbo);
    }
    this.targets = [this.target(w, h), this.target(w, h)];
  }

  /**
   * Runs the photo's passes. When the output fits one piece it is drawn into `canvas`; a bigger
   * one is read with `picture()`.
   */
  render(input: PhotoPassInput) {
    const gl = this.gl;
    if (!this.source) return;
    const { w, h } = this.out;
    const units: [number, number] = [input.units.w, input.units.h];
    const a = input.adjustments;
    gl.viewport(0, 0, w, h);
    let current = this.source;
    let next = 0;
    const pass = (p: Program, set: () => void, inputs: WebGLTexture[]) => {
      const out = this.targets[next];
      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
      gl.useProgram(p.program);
      inputs.forEach((tex, i) => {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, tex);
      });
      this.set2(p, 'uUnits', units);
      this.set2(p, 'uPx', [w, h]);
      set();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      current = out.tex;
      next = 1 - next;
    };

    if (input.adjustmentsVisible) {
      const u = adjustmentUniforms(a) as unknown as Record<string, number>;
      pass(this.adjust, () => {
        this.setInt(this.adjust, 'image', 0);
        this.setInt(this.adjust, 'maskImage', 0);
        for (const [k, v] of Object.entries(u)) this.set1(this.adjust, k, v);
      }, [current]);
    }
    const r = retroUniformsOf(a, units[0], units[1]) as unknown as Record<string, number>;
    // With every retro effect and the overlay texture off the shader returns its input: skip the
    // full-picture pass (a third of the GPU fill on a slow phone).
    const retroOn =
      r.retroAgingBlend > 0.0001 ||
      r.retroGrainBlend > 0.0001 ||
      r.retroVignetteBlend > 0.0001 ||
      (r.overlayType > 0.5 && r.overlayOpacity > 0.0001);
    if (retroOn)
      pass(this.retro, () => {
        this.setInt(this.retro, 'image', 0);
        for (const [k, v] of Object.entries(r)) this.set1(this.retro, k, v);
      }, [current]);
    for (const b of input.blends) {
      const tex = this.blendTexture(b.image);
      // Cover fit: the part of `top` with the rect's shape, centred.
      const ta = b.image.width / b.image.height;
      const ra = w / h;
      const uv = ta > ra ? [(1 - ra / ta) / 2, 0, ra / ta, 1] : [0, (1 - ta / ra) / 2, 1, ta / ra];
      pass(this.blend, () => {
        this.setInt(this.blend, 'image', 0);
        this.setInt(this.blend, 'top', 1);
        gl.uniform4fv(this.loc(this.blend, 'topUv'), uv);
        this.set1(this.blend, 'mode', BLEND_MODES.indexOf(blendModeAt(b.blend)));
        this.set1(this.blend, 'opacity', b.opacity);
      }, [current, tex]);
    }
    const m = perspectiveMatrixOf(a, units[0], units[1]);
    const inv: Mat3 = m ? invertMat3(m) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    this.last = { tex: current, inv, units };
    if (w <= TILE && h <= TILE) this.present(0, 0, w, h);
  }

  /** The perspective pass for the output's piece at (x, y), drawn into `canvas`. */
  private present(x: number, y: number, tw: number, th: number) {
    const gl = this.gl;
    if (!this.last) return;
    if (this.canvas.width !== tw) this.canvas.width = tw;
    if (this.canvas.height !== th) this.canvas.height = th;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, tw, th);
    gl.useProgram(this.warp.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.last.tex);
    this.setInt(this.warp, 'image', 0);
    this.set2(this.warp, 'uUnits', this.last.units);
    this.set2(this.warp, 'uPx', [this.out.w, this.out.h]);
    gl.uniform3f(this.loc(this.warp, 'uTile'), x, y, th);
    // Row-major (Skia's layout): WebGL2 transposes it for us.
    gl.uniformMatrix3fv(this.loc(this.warp, 'inv'), true, this.last.inv as unknown as number[]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** The last render at its full output size: `canvas` itself, or a 2D canvas put together piece by piece. */
  picture(): HTMLCanvasElement {
    const { w, h } = this.out;
    if (w <= TILE && h <= TILE) return this.canvas;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d')!;
    for (let y = 0; y < h; y += TILE) {
      for (let x = 0; x < w; x += TILE) {
        const tw = Math.min(TILE, w - x);
        const th = Math.min(TILE, h - y);
        this.present(x, y, tw, th);
        ctx.drawImage(this.canvas, x, y);
      }
    }
    return out;
  }

  /**
   * Frees the GPU memory now: the browser only collects a lost context when it likes, and an
   * export's 50 MP textures stayed held (+340 MB on the Poco) until then.
   */
  dispose() {
    const gl = this.gl;
    if (this.source) gl.deleteTexture(this.source);
    for (const tex of this.blendTextures.values()) gl.deleteTexture(tex);
    for (const t of this.targets) {
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fbo);
    }
    this.source = null;
    this.blendTextures.clear();
    this.targets = [];
    this.canvas.width = this.canvas.height = 0;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  private blendTexture(image: BlendImage['image']): WebGLTexture {
    let tex = this.blendTextures.get(image);
    if (!tex) {
      tex = this.texture(image, true);
      this.blendTextures.set(image, tex);
    }
    return tex;
  }

  private texture(image: TexImageSource, mipmaps: boolean): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    this.params();
    if (mipmaps) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    }
    return tex;
  }

  private target(w: number, h: number) {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.params();
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo };
  }

  private params() {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private compile(fs: string): Program {
    const gl = this.gl;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
      return s;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, shader(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(program, 0, 'a');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'link');
    return { program, uniforms: new Map() };
  }

  private loc(p: Program, name: string) {
    if (!p.uniforms.has(name)) p.uniforms.set(name, this.gl.getUniformLocation(p.program, name));
    return p.uniforms.get(name)!;
  }
  private set1(p: Program, name: string, v: number) {
    this.gl.uniform1f(this.loc(p, name), v);
  }
  private set2(p: Program, name: string, v: [number, number]) {
    this.gl.uniform2f(this.loc(p, name), v[0], v[1]);
  }
  private setInt(p: Program, name: string, v: number) {
    this.gl.uniform1i(this.loc(p, name), v);
  }
}
