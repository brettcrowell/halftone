import { ColorMode, getChromaDimensions, type DecodedFrame, type RawPlanes } from '../codec/types';
import { ANGLE_PRESETS, ViewMode, type RenderConfig } from './types';
import fullscreenVertSrc from './shaders/fullscreen.vert.glsl?raw';
import samplePackedFragSrc from './shaders/sample_packed.frag.glsl?raw';
import halftoneFragSrc from './shaders/halftone.frag.glsl?raw';

const DEG_TO_RAD = Math.PI / 180;

interface PboSlot {
  pbo: WebGLBuffer;
  fence: WebGLSync | null;
  cols: number;
  rows: number;
  colorMode: ColorMode;
  fboW: number;
  fboH: number;
  timestampMs: number;
}

export interface SampledCapture {
  planes: RawPlanes;
  timestampMs: number;
  captureMs: number;
}

export interface RenderResult {
  renderMs: number;
  skipped: boolean;
}

/**
 * Compute centered cover-crop UV rect `(offsetX, offsetY, scaleX, scaleY)` so a
 * source frame (`srcW × srcH`) maps cleanly onto a target grid (`dstW × dstH`)
 * without stretching or letterboxing.
 */
export function computeCoverUvRect(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): [number, number, number, number] {
  if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
    return [0, 0, 1, 1];
  }
  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  if (Math.abs(srcAspect - dstAspect) < 1e-4) {
    return [0, 0, 1, 1];
  }
  if (srcAspect > dstAspect) {
    // Source is wider than target: crop left/right symmetrically
    const scaleX = dstAspect / srcAspect;
    return [0.5 * (1 - scaleX), 0, scaleX, 1];
  }
  // Source is taller than target: crop top/bottom symmetrically
  const scaleY = srcAspect / dstAspect;
  return [0, 0.5 * (1 - scaleY), 1, scaleY];
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown error';
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${log}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('Failed to create WebGL program');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? 'unknown error';
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
}

function createTexture(
  gl: WebGL2RenderingContext,
  minFilter: number,
  magFilter: number,
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('Failed to create WebGL texture');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, magFilter);
  return tex;
}

function computePackedFboSize(
  cols: number,
  rows: number,
  colorMode: ColorMode,
): { fboW: number; fboH: number; packMode: number } {
  if (colorMode === ColorMode.Mono) {
    return { fboW: (cols + 3) >> 2, fboH: rows, packMode: 0 };
  }
  if (colorMode === ColorMode.YCbCr420) {
    const { chromaRows } = getChromaDimensions(cols, rows, colorMode);
    return { fboW: (cols + 3) >> 2, fboH: rows + chromaRows, packMode: 1 };
  }
  return { fboW: cols, fboH: rows, packMode: 2 };
}

/**
 * Unified WebGL2 engine handling:
 * 1. Pass 1 (Capture): GPU mipmapped area-averaged downsampling (with center-crop
 *    UV mapping for edge-to-edge portrait capture) into a packed RGBA8 FBO
 *    + double-buffered PIXEL_PACK_BUFFER (PBO) + fenceSync non-blocking readback
 *    (with automatic sync fallback for mobile drivers that throttle fence resolution).
 * 2. Pass 2 (Render): Single-draw-call fullscreen halftone screening at maximum native
 *    display resolution (viewport × devicePixelRatio), filling vertical viewports
 *    edge-to-edge without black bars and skipping static frames at zero GPU cost.
 */
export class WebGLHalftoneEngine {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;

  private readonly emptyVao: WebGLVertexArrayObject;
  private readonly sampleProg: WebGLProgram;
  private readonly halftoneProg: WebGLProgram;

  // Textures & FBO
  private readonly texSource: WebGLTexture;
  private readonly texFbo: WebGLTexture;
  private readonly fbo: WebGLFramebuffer;

  private readonly texY: WebGLTexture;
  private readonly texCb: WebGLTexture;
  private readonly texCr: WebGLTexture;
  private readonly texDiff: WebGLTexture;

  // Double-buffered async PBO readback ring (FIFO of size 2) + mobile stall safety net
  private readonly pboSlots: [PboSlot, PboSlot];
  private pboHead = 0;
  private pboCount = 0;
  private pboStallTicks = 0;
  private forceSyncReadback = false;

  // Cached uniform locations
  private readonly uSample: {
    source: WebGLUniformLocation | null;
    gridSize: WebGLUniformLocation | null;
    mirror: WebGLUniformLocation | null;
    packMode: WebGLUniformLocation | null;
    sourceUvRect: WebGLUniformLocation | null;
  };

  private readonly uHalftone: {
    texY: WebGLUniformLocation | null;
    texCb: WebGLUniformLocation | null;
    texCr: WebGLUniformLocation | null;
    texDiff: WebGLUniformLocation | null;
    texSource: WebGLUniformLocation | null;
    canvasSize: WebGLUniformLocation | null;
    gridSize: WebGLUniformLocation | null;
    colorMode: WebGLUniformLocation | null;
    maskType: WebGLUniformLocation | null;
    paperStyle: WebGLUniformLocation | null;
    viewMode: WebGLUniformLocation | null;
    hasSourceTex: WebGLUniformLocation | null;
    mirror: WebGLUniformLocation | null;
    fillMode: WebGLUniformLocation | null;
    sourceUvRect: WebGLUniformLocation | null;
    anglesCos: WebGLUniformLocation | null;
    anglesSin: WebGLUniformLocation | null;
    dotGainGamma: WebGLUniformLocation | null;
    gcr: WebGLUniformLocation | null;
    splitPos: WebGLUniformLocation | null;
  };

  // Sampler FBO & reusable CPU extraction buffers
  private fboCols = 0;
  private fboRows = 0;
  private fboColorMode: ColorMode | null = null;
  private fboW = 0;
  private fboH = 0;
  private lastSourceUvRect: [number, number, number, number] = [0, 0, 1, 1];
  private readbackRgba = new Uint8Array(0);
  private planeY = new Uint8Array(0);
  private planeCb = new Uint8Array(0);
  private planeCr = new Uint8Array(0);

  // Decoded display texture dimensions & idle-skip cache
  private texYCols = 0;
  private texYRows = 0;
  private texCCols = 0;
  private texCRows = 0;
  private hasSourceUploaded = false;
  private hasRenderedFrame = false;
  private lastRenderKey = '';
  private lastFrameWasStatic = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error('WebGL2 is required but not supported by this browser.');
    }
    this.gl = gl;

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    const vao = gl.createVertexArray();
    if (!vao) throw new Error('Failed to create VAO');
    this.emptyVao = vao;

    this.sampleProg = linkProgram(gl, fullscreenVertSrc, samplePackedFragSrc);
    this.halftoneProg = linkProgram(gl, fullscreenVertSrc, halftoneFragSrc);

    // Textures
    this.texSource = createTexture(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR);
    this.texFbo = createTexture(gl, gl.NEAREST, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error('Failed to create WebGL framebuffer');
    this.fbo = fbo;

    this.texY = createTexture(gl, gl.LINEAR, gl.LINEAR);
    this.texCb = createTexture(gl, gl.LINEAR, gl.LINEAR);
    this.texCr = createTexture(gl, gl.LINEAR, gl.LINEAR);
    this.texDiff = createTexture(gl, gl.NEAREST, gl.NEAREST);

    // Double-buffered PIXEL_PACK_BUFFER slots
    const pbo0 = gl.createBuffer();
    const pbo1 = gl.createBuffer();
    if (!pbo0 || !pbo1) throw new Error('Failed to create WebGL2 PBO buffers');
    this.pboSlots = [
      { pbo: pbo0, fence: null, cols: 0, rows: 0, colorMode: ColorMode.YCbCr420, fboW: 0, fboH: 0, timestampMs: 0 },
      { pbo: pbo1, fence: null, cols: 0, rows: 0, colorMode: ColorMode.YCbCr420, fboW: 0, fboH: 0, timestampMs: 0 },
    ];

    // Uniform locations
    this.uSample = {
      source: gl.getUniformLocation(this.sampleProg, 'uSource'),
      gridSize: gl.getUniformLocation(this.sampleProg, 'uGridSize'),
      mirror: gl.getUniformLocation(this.sampleProg, 'uMirror'),
      packMode: gl.getUniformLocation(this.sampleProg, 'uPackMode'),
      sourceUvRect: gl.getUniformLocation(this.sampleProg, 'uSourceUvRect'),
    };

    this.uHalftone = {
      texY: gl.getUniformLocation(this.halftoneProg, 'uTexY'),
      texCb: gl.getUniformLocation(this.halftoneProg, 'uTexCb'),
      texCr: gl.getUniformLocation(this.halftoneProg, 'uTexCr'),
      texDiff: gl.getUniformLocation(this.halftoneProg, 'uTexDiff'),
      texSource: gl.getUniformLocation(this.halftoneProg, 'uTexSource'),
      canvasSize: gl.getUniformLocation(this.halftoneProg, 'uCanvasSize'),
      gridSize: gl.getUniformLocation(this.halftoneProg, 'uGridSize'),
      colorMode: gl.getUniformLocation(this.halftoneProg, 'uColorMode'),
      maskType: gl.getUniformLocation(this.halftoneProg, 'uMaskType'),
      paperStyle: gl.getUniformLocation(this.halftoneProg, 'uPaperStyle'),
      viewMode: gl.getUniformLocation(this.halftoneProg, 'uViewMode'),
      hasSourceTex: gl.getUniformLocation(this.halftoneProg, 'uHasSourceTex'),
      mirror: gl.getUniformLocation(this.halftoneProg, 'uMirror'),
      fillMode: gl.getUniformLocation(this.halftoneProg, 'uFillMode'),
      sourceUvRect: gl.getUniformLocation(this.halftoneProg, 'uSourceUvRect'),
      anglesCos: gl.getUniformLocation(this.halftoneProg, 'uAnglesCos'),
      anglesSin: gl.getUniformLocation(this.halftoneProg, 'uAnglesSin'),
      dotGainGamma: gl.getUniformLocation(this.halftoneProg, 'uDotGainGamma'),
      gcr: gl.getUniformLocation(this.halftoneProg, 'uGcr'),
      splitPos: gl.getUniformLocation(this.halftoneProg, 'uSplitPos'),
    };

    // Bind static texture unit indices once
    gl.useProgram(this.sampleProg);
    gl.uniform1i(this.uSample.source, 0);

    gl.useProgram(this.halftoneProg);
    gl.uniform1i(this.uHalftone.texY, 0);
    gl.uniform1i(this.uHalftone.texCb, 1);
    gl.uniform1i(this.uHalftone.texCr, 2);
    gl.uniform1i(this.uHalftone.texDiff, 3);
    gl.uniform1i(this.uHalftone.texSource, 4);
  }

  /**
   * Always keep the display canvas sized at full native physical resolution
   * (clientWidth × DPR by clientHeight × DPR).
   */
  syncCanvasSize(): { width: number; height: number; resized: boolean } {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    let resized = false;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      resized = true;
    }
    return { width, height, resized };
  }

  /** Discard any in-flight PBO captures (e.g., on resolution/mode/source switch). */
  invalidatePbo(): void {
    const gl = this.gl;
    for (const slot of this.pboSlots) {
      if (slot.fence) {
        gl.deleteSync(slot.fence);
        slot.fence = null;
      }
    }
    this.pboHead = 0;
    this.pboCount = 0;
    this.pboStallTicks = 0;
  }

  /** Force the next renderDecoded() call to redraw even if totalChangedCells === 0. */
  invalidateRenderCache(): void {
    this.hasRenderedFrame = false;
    this.lastRenderKey = '';
    this.lastFrameWasStatic = false;
  }

  private ensureSampleFbo(cols: number, rows: number, colorMode: ColorMode): number {
    const gl = this.gl;
    const { fboW, fboH, packMode } = computePackedFboSize(cols, rows, colorMode);

    if (this.fboCols !== cols || this.fboRows !== rows || this.fboColorMode !== colorMode) {
      this.invalidatePbo();
      this.fboCols = cols;
      this.fboRows = rows;
      this.fboColorMode = colorMode;
      this.fboW = fboW;
      this.fboH = fboH;

      gl.bindTexture(gl.TEXTURE_2D, this.texFbo);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, fboW, fboH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texFbo, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      const byteLen = fboW * fboH * 4;
      this.readbackRgba = new Uint8Array(byteLen);
      for (const slot of this.pboSlots) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLen, gl.STREAM_READ);
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

      const yLen = cols * rows;
      if (this.planeY.length !== yLen) {
        this.planeY = new Uint8Array(yLen);
      }
      const { chromaCols, chromaRows } = getChromaDimensions(cols, rows, colorMode);
      const cLen = chromaCols * chromaRows;
      if (this.planeCb.length !== cLen) {
        this.planeCb = new Uint8Array(cLen);
        this.planeCr = new Uint8Array(cLen);
      }
    }

    return packMode;
  }

  private renderSourceToFbo(
    source: HTMLVideoElement | HTMLCanvasElement,
    cols: number,
    rows: number,
    packMode: number,
    mirror: boolean,
  ): void {
    const gl = this.gl;
    const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    const uvRect = computeCoverUvRect(srcW, srcH, cols, rows);
    this.lastSourceUvRect = uvRect;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texSource);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.hasSourceUploaded = true;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.fboW, this.fboH);
    gl.useProgram(this.sampleProg);
    gl.uniform2f(this.uSample.gridSize, cols, rows);
    gl.uniform1i(this.uSample.mirror, mirror ? 1 : 0);
    gl.uniform1i(this.uSample.packMode, packMode);
    gl.uniform4f(this.uSample.sourceUvRect, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);

    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private unpackPackedReadback(
    rgba: Uint8Array,
    cols: number,
    rows: number,
    colorMode: ColorMode,
    fboW: number,
    target?: RawPlanes,
  ): RawPlanes {
    const { chromaCols, chromaRows } = getChromaDimensions(cols, rows, colorMode);
    const yOut = target && target.y.length === cols * rows ? target.y : this.planeY;
    const rowStride = fboW * 4;

    if (colorMode === ColorMode.Mono) {
      if (rowStride === cols) {
        yOut.set(rgba.subarray(0, cols * rows));
      } else {
        for (let r = 0; r < rows; r++) {
          const srcOff = r * rowStride;
          yOut.set(rgba.subarray(srcOff, srcOff + cols), r * cols);
        }
      }
      return { cols, rows, chromaCols: 0, chromaRows: 0, y: yOut };
    }

    const cLen = chromaCols * chromaRows;
    const cbOut = target?.cb && target.cb.length === cLen ? target.cb : this.planeCb;
    const crOut = target?.cr && target.cr.length === cLen ? target.cr : this.planeCr;

    if (colorMode === ColorMode.YCbCr444) {
      const total = cols * rows;
      for (let i = 0, p = 0; i < total; i++, p += 4) {
        yOut[i] = rgba[p];
        cbOut[i] = rgba[p + 1];
        crOut[i] = rgba[p + 2];
      }
      return { cols, rows, chromaCols, chromaRows, y: yOut, cb: cbOut, cr: crOut };
    }

    // YCbCr 4:2:0 atlas: top `rows` = packed 4xY/texel, bottom `chromaRows` = packed 2x(Cb,Cr)/texel
    if (rowStride === cols) {
      yOut.set(rgba.subarray(0, cols * rows));
    } else {
      for (let r = 0; r < rows; r++) {
        const srcOff = r * rowStride;
        yOut.set(rgba.subarray(srcOff, srcOff + cols), r * cols);
      }
    }

    const chromaBase = rows * rowStride;
    const pairs = chromaCols >> 1;
    const hasOdd = (chromaCols & 1) !== 0;
    for (let crRow = 0; crRow < chromaRows; crRow++) {
      const srcRow = chromaBase + crRow * rowStride;
      const dstRow = crRow * chromaCols;
      for (let px = 0; px < pairs; px++) {
        const sp = srcRow + (px << 2);
        const dp = dstRow + (px << 1);
        cbOut[dp] = rgba[sp];
        crOut[dp] = rgba[sp + 1];
        cbOut[dp + 1] = rgba[sp + 2];
        crOut[dp + 1] = rgba[sp + 3];
      }
      if (hasOdd) {
        const sp = srcRow + (pairs << 2);
        const dp = dstRow + (pairs << 1);
        cbOut[dp] = rgba[sp];
        crOut[dp] = rgba[sp + 1];
      }
    }

    return { cols, rows, chromaCols, chromaRows, y: yOut, cb: cbOut, cr: crOut };
  }

  /**
   * Non-blocking WebGL2 PBO double-buffered capture:
   * - Harvests the previously queued PBO slot if its GPU fence has signaled (0ms stall).
   * - Submits the current video frame into the next PBO slot via async DMA `readPixels(..., 0)`.
   * - Automatically falls back to synchronous packed readPixels if a mobile driver stalls fences.
   */
  sampleSourceAsync(
    source: HTMLVideoElement | HTMLCanvasElement,
    cols: number,
    rows: number,
    colorMode: ColorMode,
    mirror: boolean,
    timestampMs: number,
    targetPlanes?: RawPlanes,
  ): SampledCapture | null {
    if (this.forceSyncReadback) {
      const res = this.sampleSource(source, cols, rows, colorMode, mirror, targetPlanes);
      return { planes: res.planes, timestampMs, captureMs: res.captureMs };
    }

    const t0 = performance.now();
    const gl = this.gl;
    const packMode = this.ensureSampleFbo(cols, rows, colorMode);

    // 1. Harvest oldest pending PBO if GPU DMA finished (non-blocking poll)
    let harvested: SampledCapture | null = null;
    if (this.pboCount > 0) {
      const oldest = this.pboSlots[this.pboHead];
      if (oldest.fence) {
        const status = gl.clientWaitSync(oldest.fence, 0, 0);
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
          this.pboStallTicks = 0;
          gl.deleteSync(oldest.fence);
          oldest.fence = null;
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, oldest.pbo);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.readbackRgba);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

          const planes = this.unpackPackedReadback(
            this.readbackRgba,
            oldest.cols,
            oldest.rows,
            oldest.colorMode,
            oldest.fboW,
            targetPlanes,
          );
          this.pboHead = (this.pboHead + 1) & 1;
          this.pboCount--;

          harvested = {
            planes,
            timestampMs: oldest.timestampMs,
            captureMs: 0, // populated after submit
          };
        } else if (status === gl.WAIT_FAILED) {
          // Driver cannot resolve sync objects; switch cleanly to packed sync readback
          this.invalidatePbo();
          this.forceSyncReadback = true;
          const res = this.sampleSource(source, cols, rows, colorMode, mirror, targetPlanes);
          return { planes: res.planes, timestampMs, captureMs: res.captureMs };
        }
      }
    }

    // 2. Submit new async GPU downsample + non-blocking PBO pack if a slot is free
    if (this.pboCount < 2) {
      const writeIdx = (this.pboHead + this.pboCount) & 1;
      const slot = this.pboSlots[writeIdx];
      this.renderSourceToFbo(source, cols, rows, packMode, mirror);

      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
      gl.readPixels(0, 0, this.fboW, this.fboH, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      slot.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!slot.fence) {
        this.invalidatePbo();
        this.forceSyncReadback = true;
        const res = this.sampleSource(source, cols, rows, colorMode, mirror, targetPlanes);
        return { planes: res.planes, timestampMs, captureMs: res.captureMs };
      }
      slot.cols = cols;
      slot.rows = rows;
      slot.colorMode = colorMode;
      slot.fboW = this.fboW;
      slot.fboH = this.fboH;
      slot.timestampMs = timestampMs;
      this.pboCount++;
      gl.flush();
    } else if (!harvested) {
      // Both PBO slots stayed pending across consecutive ticks (mobile WebKit fence throttle guard)
      this.pboStallTicks++;
      gl.flush();
      if (this.pboStallTicks >= 4) {
        this.invalidatePbo();
        this.forceSyncReadback = true;
        const res = this.sampleSource(source, cols, rows, colorMode, mirror, targetPlanes);
        return { planes: res.planes, timestampMs, captureMs: res.captureMs };
      }
    }

    if (harvested) {
      harvested.captureMs = performance.now() - t0;
    }
    return harvested;
  }

  /**
   * Synchronous packed FBO capture (used as automatic mobile fallback or in tests).
   */
  sampleSource(
    source: HTMLVideoElement | HTMLCanvasElement,
    cols: number,
    rows: number,
    colorMode: ColorMode,
    mirror: boolean,
    targetPlanes?: RawPlanes,
  ): { planes: RawPlanes; captureMs: number } {
    const t0 = performance.now();
    const gl = this.gl;
    const packMode = this.ensureSampleFbo(cols, rows, colorMode);

    this.renderSourceToFbo(source, cols, rows, packMode, mirror);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.readPixels(0, 0, this.fboW, this.fboH, gl.RGBA, gl.UNSIGNED_BYTE, this.readbackRgba);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const planes = this.unpackPackedReadback(
      this.readbackRgba,
      cols,
      rows,
      colorMode,
      this.fboW,
      targetPlanes,
    );
    return { planes, captureMs: performance.now() - t0 };
  }

  /**
   * Upload decoded HTV2 planes and render the full-resolution halftone output
   * in a single WebGL2 draw call. Uses edge-to-edge cover framing when the display
   * is held in vertical orientation, and skips texture uploads & redraw completely
   * when nothing changed (idle-frame zero-work path).
   */
  renderDecoded(
    frame: DecodedFrame,
    config: RenderConfig,
    allowLiveSourceSplit: boolean,
    forceRedraw = false,
  ): RenderResult {
    const t0 = performance.now();
    const gl = this.gl;
    const { width: canvasW, height: canvasH, resized } = this.syncCanvasSize();
    const { cols, rows, colorMode } = frame.header;
    const hasSrc = allowLiveSourceSplit && this.hasSourceUploaded ? 1 : 0;
    // In vertical orientation, fill the entire screen edge-to-edge (cover mode)
    const fillMode = canvasH > canvasW ? 1 : 0;
    const uvRect = this.lastSourceUvRect;

    const renderKey =
      `${canvasW}x${canvasH}|${cols}x${rows}|${colorMode}|${fillMode}|` +
      `${uvRect[0].toFixed(4)},${uvRect[1].toFixed(4)},${uvRect[2].toFixed(4)},${uvRect[3].toFixed(4)}|` +
      `${config.maskType}|${config.paperStyle}|${config.viewMode}|${config.anglePreset}|` +
      `${config.angleOffsetDeg}|${config.dotGain}|${config.gcr}|${config.splitPos}|` +
      `${config.mirror ? 1 : 0}|${hasSrc}`;

    const isStaticFrame = frame.totalChangedCells === 0;
    const canSkip =
      !forceRedraw &&
      !resized &&
      this.hasRenderedFrame &&
      isStaticFrame &&
      renderKey === this.lastRenderKey &&
      config.viewMode !== ViewMode.SplitCompare &&
      (config.viewMode !== ViewMode.DiffHeatmap || this.lastFrameWasStatic);

    if (canSkip) {
      return { renderMs: 0, skipped: true };
    }

    // Upload Y and Diff planes (skip texSubImage2D if dimensions match and frame is static!)
    const yDimsChanged = this.texYCols !== cols || this.texYRows !== rows;
    if (yDimsChanged || !isStaticFrame || config.viewMode === ViewMode.DiffHeatmap) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texY);
      if (yDimsChanged) {
        this.texYCols = cols;
        this.texYRows = rows;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cols, rows, 0, gl.RED, gl.UNSIGNED_BYTE, frame.y);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, this.texDiff);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.R8,
          cols,
          rows,
          0,
          gl.RED,
          gl.UNSIGNED_BYTE,
          frame.changedMask,
        );
      } else {
        if (!isStaticFrame) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RED, gl.UNSIGNED_BYTE, frame.y);
        }
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, this.texDiff);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          cols,
          rows,
          gl.RED,
          gl.UNSIGNED_BYTE,
          frame.changedMask,
        );
      }
    }

    // Upload Cb & Cr planes
    const cCols = frame.chromaCols;
    const cRows = frame.chromaRows;
    const cDimsChanged = this.texCCols !== cCols || this.texCRows !== cRows;
    if (cDimsChanged) {
      this.texCCols = cCols;
      this.texCRows = cRows;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.texCb);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cCols, cRows, 0, gl.RED, gl.UNSIGNED_BYTE, frame.cb);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.texCr);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cCols, cRows, 0, gl.RED, gl.UNSIGNED_BYTE, frame.cr);
    } else if (colorMode !== ColorMode.Mono && !isStaticFrame) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.texCb);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cCols, cRows, gl.RED, gl.UNSIGNED_BYTE, frame.cb);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.texCr);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cCols, cRows, gl.RED, gl.UNSIGNED_BYTE, frame.cr);
    }

    // Bind live source texture on unit 4 for Split Compare
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.texSource);

    // Draw fullscreen halftone pass with CPU-precomputed screen trig & dot-gain gamma
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvasW, canvasH);
    gl.useProgram(this.halftoneProg);

    const baseAngles = ANGLE_PRESETS[config.anglePreset];
    const off = config.angleOffsetDeg;
    const aC = (baseAngles[0] + off) * DEG_TO_RAD;
    const aM = (baseAngles[1] + off) * DEG_TO_RAD;
    const aY = (baseAngles[2] + off) * DEG_TO_RAD;
    const aK = (baseAngles[3] + off) * DEG_TO_RAD;
    const dotGainGamma = Math.pow(2, -config.dotGain * 1.5);

    gl.uniform2f(this.uHalftone.canvasSize, canvasW, canvasH);
    gl.uniform2f(this.uHalftone.gridSize, cols, rows);
    gl.uniform1i(this.uHalftone.colorMode, colorMode);
    gl.uniform1i(this.uHalftone.maskType, config.maskType);
    gl.uniform1i(this.uHalftone.paperStyle, config.paperStyle);
    gl.uniform1i(this.uHalftone.viewMode, config.viewMode);
    gl.uniform1i(this.uHalftone.hasSourceTex, hasSrc);
    gl.uniform1i(this.uHalftone.mirror, config.mirror ? 1 : 0);
    gl.uniform1i(this.uHalftone.fillMode, fillMode);
    gl.uniform4f(this.uHalftone.sourceUvRect, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
    gl.uniform4f(
      this.uHalftone.anglesCos,
      Math.cos(aC),
      Math.cos(aM),
      Math.cos(aY),
      Math.cos(aK),
    );
    gl.uniform4f(
      this.uHalftone.anglesSin,
      Math.sin(aC),
      Math.sin(aM),
      Math.sin(aY),
      Math.sin(aK),
    );
    gl.uniform1f(this.uHalftone.dotGainGamma, dotGainGamma);
    gl.uniform1f(this.uHalftone.gcr, config.gcr);
    gl.uniform1f(this.uHalftone.splitPos, config.splitPos);

    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    this.hasRenderedFrame = true;
    this.lastRenderKey = renderKey;
    this.lastFrameWasStatic = isStaticFrame;

    return { renderMs: performance.now() - t0, skipped: false };
  }

  destroy(): void {
    const gl = this.gl;
    this.invalidatePbo();
    for (const slot of this.pboSlots) {
      gl.deleteBuffer(slot.pbo);
    }
    gl.deleteTexture(this.texSource);
    gl.deleteTexture(this.texFbo);
    gl.deleteTexture(this.texY);
    gl.deleteTexture(this.texCb);
    gl.deleteTexture(this.texCr);
    gl.deleteTexture(this.texDiff);
    gl.deleteFramebuffer(this.fbo);
    gl.deleteVertexArray(this.emptyVao);
    gl.deleteProgram(this.sampleProg);
    gl.deleteProgram(this.halftoneProg);
  }
}
