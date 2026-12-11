import { TestPatternSource } from '../capture/TestPatternSource';
import { WebcamSource, type CameraFacing } from '../capture/WebcamSource';
import { packHtvClip, unpackHtvClip } from '../codec/container';
import { parseFrameHeader } from '../codec/decoder';
import {
  ColorMode,
  FrameType,
  computeRawPackedBytes,
  getChromaDimensions,
  type DecodedFrame,
  type EncoderConfig,
  type RawPlanes,
} from '../codec/types';
import { exportDecodedFrameToSvg } from '../renderer/svgExporter';
import {
  HalftoneMaskType,
  PaperStyle,
  ViewMode,
  type RenderConfig,
} from '../renderer/types';
import { WebGLHalftoneEngine } from '../renderer/WebGLHalftoneEngine';
import type {
  CodecWorkerRequest,
  CodecWorkerResponse,
  SpareDecodedBuffers,
} from './codecWorkerTypes';
import { MetricsCollector, type PipelineTelemetry } from './metrics';

export type SourceMode = 'webcam' | 'pattern' | 'replay';

export interface ClipStatus {
  recording: boolean;
  frameCount: number;
  totalBytes: number;
  durationMs: number;
}

export interface PipelineCallbacks {
  onTelemetry: (telemetry: PipelineTelemetry) => void;
  onClipStatus: (clip: ClipStatus) => void;
  onSourceNotice: (notice: string | null) => void;
  onGridDimensionsChange?: (cols: number, rows: number) => void;
  onRenderConfigSync?: (partial: Partial<RenderConfig>) => void;
  onCameraFacingChange?: (facing: CameraFacing) => void;
}

export const DEFAULT_GRID_LONG_EDGE = 240;

export const DEFAULT_ENCODER_CONFIG: EncoderConfig = {
  cols: 240,
  rows: 135,
  colorMode: ColorMode.YCbCr420,
  bitDepth: 5,
  chromaBitDepth: 4,
  deadzone: 7,
  keyframeInterval: 60,
  temporalSmooth: true,
  motionEstimation: true,
};

export const DEFAULT_RENDER_CONFIG: RenderConfig = {
  maskType: HalftoneMaskType.Euclidean,
  paperStyle: PaperStyle.White,
  viewMode: ViewMode.Halftone,
  anglePreset: 'offset-standard',
  angleOffsetDeg: 0,
  dotGain: 0,
  gcr: 0.8,
  splitPos: 0.5,
  mirror: true,
  fillScreen: false,
};

/**
 * Compute halftone grid dimensions matching the target aspect ratio
 * for a given long-edge density, keeping `cols` aligned to a multiple of 4
 * so packed GPU FBO readback stays on its zero-copy fast path.
 */
export function computeGridForAspect(
  longEdge: number,
  targetW: number,
  targetH: number,
): { cols: number; rows: number } {
  const clampedLong = Math.max(64, Math.min(1280, Math.round(longEdge / 4) * 4));
  const safeW = Math.max(1, targetW);
  const safeH = Math.max(1, targetH);
  const aspect = safeW / safeH;

  if (aspect >= 1) {
    const cols = clampedLong;
    const rows = Math.max(16, Math.round(cols / aspect));
    return { cols, rows };
  }

  const rows = clampedLong;
  const cols = Math.max(16, Math.round((rows * aspect) / 4) * 4);
  return { cols, rows };
}

export class HalftonePipeline {
  private readonly engine: WebGLHalftoneEngine;
  private readonly webcam = new WebcamSource();
  private readonly pattern = new TestPatternSource(1280, 720);
  private readonly worker: Worker;
  private readonly metrics = new MetricsCollector();
  private readonly callbacks: PipelineCallbacks;

  private encoderConfig: Required<EncoderConfig>;
  private renderConfig: RenderConfig;
  private gridLongEdge: number;
  private lastSourceW = 1280;
  private lastSourceH = 720;
  private cameraFacing: CameraFacing = 'user';
  private sourceMode: SourceMode = 'webcam';
  private targetFps = 30;
  private paused = false;

  private rafId: number | null = null;
  private lastProcessedMs = 0;
  private streamStartMs = performance.now();
  private lastTelemetryPushMs = 0;

  // Worker scheduling & zero-GC ping-pong buffer pools
  private workerBusy = false;
  private nextRequestId = 1;
  private configGeneration = 1;
  private capturePool: RawPlanes | null = null;
  private lastDecoded: DecodedFrame | null = null;
  private spareDecoded: SpareDecodedBuffers | null = null;

  // Clip recording & playback state
  private recording = false;
  private recordStartMs = 0;
  private recordedFrames: Uint8Array[] = [];
  private recordedBytes = 0;
  private recordedDurationMs = 0;

  // Replay state
  private replayFrames: Uint8Array[] = [];
  private replayTimestamps: number[] = [];
  private replayIndex = 0;
  private replayOriginMs = 0;
  private replayDurationMs = 0;

  private resizeObserver: ResizeObserver | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    callbacks: PipelineCallbacks,
    encoderConfig: EncoderConfig = DEFAULT_ENCODER_CONFIG,
    renderConfig: RenderConfig = DEFAULT_RENDER_CONFIG,
  ) {
    this.engine = new WebGLHalftoneEngine(canvas);
    this.encoderConfig = this.normalizeEncoderConfig(encoderConfig);
    this.gridLongEdge = Math.max(this.encoderConfig.cols, this.encoderConfig.rows);
    this.renderConfig = { ...renderConfig };
    this.callbacks = callbacks;

    this.worker = new Worker(new URL('./codecWorker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (e: MessageEvent<CodecWorkerResponse>) => {
      this.handleWorkerMessage(e.data);
    };
    this.worker.onerror = (err) => {
      this.workerBusy = false;
      this.callbacks.onSourceNotice(`Codec worker error: ${err.message}`);
    };
    this.postWorker({ type: 'init', config: this.encoderConfig });

    this.resizeObserver = new ResizeObserver(() => {
      this.syncPatternOrientation();
      if (this.sourceMode !== 'replay') {
        const srcW = this.sourceMode === 'pattern' ? this.pattern.canvas.width : this.lastSourceW;
        const srcH = this.sourceMode === 'pattern' ? this.pattern.canvas.height : this.lastSourceH;
        this.syncGridToTargetAspect(srcW, srcH);
      }
      this.rerenderLastFrame(true);
    });
    this.resizeObserver.observe(canvas);
  }

  private getViewportSize(): { width: number; height: number } {
    const w = this.engine.canvas.clientWidth;
    const h = this.engine.canvas.clientHeight;
    if (w > 0 && h > 0) return { width: w, height: h };
    if (typeof window !== 'undefined') {
      return { width: window.innerWidth, height: window.innerHeight };
    }
    return { width: 1280, height: 720 };
  }

  private getTargetGridDimensions(srcW: number, srcH: number): { cols: number; rows: number } {
    // Fill mode: size grid to the full viewport aspect ratio (center-cropped cover).
    // Fit mode: size grid to the source camera's native aspect ratio (widest uncropped FOV).
    if (this.renderConfig.fillScreen) {
      const vp = this.getViewportSize();
      return computeGridForAspect(this.gridLongEdge, vp.width, vp.height);
    }
    return computeGridForAspect(this.gridLongEdge, srcW, srcH);
  }

  private syncPatternOrientation(): void {
    if (this.sourceMode !== 'pattern') return;
    const vp = this.getViewportSize();
    if (vp.height > vp.width) {
      if (this.renderConfig.fillScreen) {
        const patW = Math.max(360, Math.round((1280 * vp.width) / vp.height));
        this.pattern.resize(patW, 1280);
      } else {
        // Match native 3:4 portrait sensor aspect in Fit mode
        this.pattern.resize(960, 1280);
      }
    } else {
      this.pattern.resize(1280, 720);
    }
  }

  private syncGridToTargetAspect(srcW: number, srcH: number): void {
    if (srcW <= 0 || srcH <= 0) return;
    this.lastSourceW = srcW;
    this.lastSourceH = srcH;
    const desired = this.getTargetGridDimensions(srcW, srcH);
    if (desired.cols !== this.encoderConfig.cols || desired.rows !== this.encoderConfig.rows) {
      this.updateEncoderConfig(desired);
      this.callbacks.onGridDimensionsChange?.(desired.cols, desired.rows);
    }
  }

  private normalizeEncoderConfig(cfg: EncoderConfig): Required<EncoderConfig> {
    const bitDepth = Math.max(2, Math.min(8, cfg.bitDepth | 0));
    const chromaBitDepth = Math.max(
      2,
      Math.min(8, (cfg.chromaBitDepth ?? Math.max(2, bitDepth - 1)) | 0),
    );
    return {
      cols: Math.max(8, cfg.cols | 0),
      rows: Math.max(8, cfg.rows | 0),
      colorMode: cfg.colorMode,
      bitDepth,
      chromaBitDepth,
      deadzone: Math.max(0, Math.min(64, cfg.deadzone)),
      keyframeInterval: Math.max(1, cfg.keyframeInterval | 0),
      temporalSmooth: cfg.temporalSmooth ?? true,
      motionEstimation: cfg.motionEstimation ?? true,
    };
  }

  private postWorker(msg: CodecWorkerRequest, transfer?: Transferable[]): void {
    if (transfer && transfer.length > 0) {
      this.worker.postMessage(msg, transfer);
    } else {
      this.worker.postMessage(msg);
    }
  }

  private acquireCapturePlanes(cols: number, rows: number, colorMode: ColorMode): RawPlanes {
    const { chromaCols, chromaRows } = getChromaDimensions(cols, rows, colorMode);
    const yLen = cols * rows;
    const cLen = chromaCols * chromaRows;

    const pool = this.capturePool;
    if (
      pool &&
      pool.y.byteLength === yLen &&
      (cLen === 0
        ? !pool.cb && !pool.cr
        : pool.cb?.byteLength === cLen && pool.cr?.byteLength === cLen)
    ) {
      pool.cols = cols;
      pool.rows = rows;
      pool.chromaCols = chromaCols;
      pool.chromaRows = chromaRows;
      return pool;
    }

    const fresh: RawPlanes =
      cLen === 0
        ? { cols, rows, chromaCols: 0, chromaRows: 0, y: new Uint8Array(yLen) }
        : {
            cols,
            rows,
            chromaCols,
            chromaRows,
            y: new Uint8Array(yLen),
            cb: new Uint8Array(cLen),
            cr: new Uint8Array(cLen),
          };
    this.capturePool = fresh;
    return fresh;
  }

  private handleWorkerMessage(msg: CodecWorkerResponse): void {
    this.workerBusy = false;

    if (msg.type === 'error') {
      if (msg.message !== 'stale-frame') {
        this.callbacks.onSourceNotice(`Codec error: ${msg.message}`);
      }
      return;
    }

    if (msg.type === 'encodedAndDecoded') {
      // Recycle input capture buffers immediately for zero-GC reuse
      const { cols, rows, colorMode } = msg.header;
      const { chromaCols, chromaRows } = getChromaDimensions(cols, rows, colorMode);
      if (
        cols === this.encoderConfig.cols &&
        rows === this.encoderConfig.rows &&
        colorMode === this.encoderConfig.colorMode
      ) {
        this.capturePool = {
          cols,
          rows,
          chromaCols,
          chromaRows,
          y: new Uint8Array(msg.recycledIn.y),
          cb: msg.recycledIn.cb ? new Uint8Array(msg.recycledIn.cb) : undefined,
          cr: msg.recycledIn.cr ? new Uint8Array(msg.recycledIn.cr) : undefined,
        };
      }

      // Drop stale frames produced before a config/source change
      if (msg.gen !== this.configGeneration || this.sourceMode === 'replay') {
        if (msg.out) this.spareDecoded = msg.out;
        return;
      }

      // Optional clip recording (guaranteed to begin cleanly on an I-frame)
      if (
        this.recording &&
        msg.packet &&
        (this.recordedFrames.length > 0 || msg.header.frameType === FrameType.Keyframe)
      ) {
        const pktView = new Uint8Array(msg.packet);
        this.recordedFrames.push(pktView);
        this.recordedBytes += pktView.byteLength;
        this.recordedDurationMs = Math.max(0, Math.round(performance.now() - this.recordStartMs));
        this.emitClipStatus();
      }

      this.applyDecodedFromWorker(
        msg.header,
        msg.chromaCols,
        msg.chromaRows,
        msg.changedCells,
        msg.totalChangedCells,
        msg.decodeMs,
        msg.planesUnchanged,
        msg.out,
      );

      if (!this.lastDecoded) return;

      const mirror = this.sourceMode === 'webcam' && this.renderConfig.mirror;
      const renderCfg: RenderConfig = { ...this.renderConfig, mirror };
      const { renderMs, skipped } = this.engine.renderDecoded(this.lastDecoded, renderCfg, true);
      const { width, height } = this.engine.canvas;
      const nowMs = performance.now();

      this.metrics.record({
        nowMs,
        bytes: msg.packetBytes,
        rawBytes: msg.rawPackedBytes,
        frameType: msg.header.frameType,
        changedCells: msg.changedCells,
        totalCells: msg.totalCells,
        mvTiles: msg.mvTiles,
        idleSkipped: skipped,
        captureMs: msg.captureMs,
        encodeMs: msg.encodeMs,
        decodeMs: msg.decodeMs,
        renderMs,
        canvasWidth: width,
        canvasHeight: height,
        gridCols: msg.header.cols,
        gridRows: msg.header.rows,
      });

      this.maybePushTelemetry(nowMs);
      return;
    }

    if (msg.type === 'decodedOnly') {
      if (msg.gen !== this.configGeneration || this.sourceMode !== 'replay') {
        if (msg.out) this.spareDecoded = msg.out;
        return;
      }

      this.applyDecodedFromWorker(
        msg.header,
        msg.chromaCols,
        msg.chromaRows,
        msg.changedCells,
        msg.totalChangedCells,
        msg.decodeMs,
        msg.planesUnchanged,
        msg.out,
      );

      if (!this.lastDecoded) return;

      const { renderMs, skipped } = this.engine.renderDecoded(
        this.lastDecoded,
        this.renderConfig,
        false,
      );
      const { cols, rows, colorMode, bitDepth, chromaBitDepth, frameType } = msg.header;
      const rawBytes = computeRawPackedBytes(cols, rows, colorMode, bitDepth, chromaBitDepth);
      const { width, height } = this.engine.canvas;
      const nowMs = performance.now();

      this.metrics.record({
        nowMs,
        bytes: msg.packetBytes,
        rawBytes,
        frameType,
        changedCells: msg.changedCells,
        totalCells: cols * rows,
        mvTiles: 0,
        idleSkipped: skipped,
        captureMs: 0,
        encodeMs: 0,
        decodeMs: msg.decodeMs,
        renderMs,
        canvasWidth: width,
        canvasHeight: height,
        gridCols: cols,
        gridRows: rows,
      });
      this.maybePushTelemetry(nowMs);
    }
  }

  private applyDecodedFromWorker(
    header: DecodedFrame['header'],
    chromaCols: number,
    chromaRows: number,
    changedCells: number,
    totalChangedCells: number,
    decodeMs: number,
    planesUnchanged: boolean,
    out?: SpareDecodedBuffers,
  ): void {
    if (planesUnchanged && this.lastDecoded) {
      if (out) this.spareDecoded = out;
      this.lastDecoded.header = header;
      this.lastDecoded.changedCells = 0;
      this.lastDecoded.totalChangedCells = 0;
      this.lastDecoded.decodeMs = decodeMs;
      this.lastDecoded.changedMask.fill(0);
      return;
    }

    if (!out) return;

    // Recycle previous display buffers into spareDecoded for the next ping-pong cycle
    if (this.lastDecoded) {
      this.spareDecoded = {
        y: this.lastDecoded.y.buffer as ArrayBuffer,
        cb: this.lastDecoded.cb.buffer as ArrayBuffer,
        cr: this.lastDecoded.cr.buffer as ArrayBuffer,
        changedMask: this.lastDecoded.changedMask.buffer as ArrayBuffer,
      };
    }

    this.lastDecoded = {
      header,
      chromaCols,
      chromaRows,
      y: new Uint8Array(out.y),
      cb: new Uint8Array(out.cb),
      cr: new Uint8Array(out.cr),
      changedMask: new Uint8Array(out.changedMask),
      changedCells,
      totalChangedCells,
      decodeMs,
    };
  }

  async start(initialSource: SourceMode = 'webcam'): Promise<SourceMode> {
    this.streamStartMs = performance.now();
    if (initialSource === 'webcam') {
      const ok = await this.enableWebcam(this.cameraFacing);
      if (ok) return 'webcam';
      await this.setSourceMode('pattern');
      return 'pattern';
    }
    await this.setSourceMode(initialSource);
    return initialSource;
  }

  private async enableWebcam(facing: CameraFacing = this.cameraFacing): Promise<boolean> {
    this.callbacks.onSourceNotice('Requesting webcam access…');
    const status = await this.webcam.start(facing);
    if (!status.active) {
      this.callbacks.onSourceNotice(
        `Webcam unavailable (${status.error ?? 'permission denied'}). Running animated test pattern.`,
      );
      return false;
    }
    this.callbacks.onSourceNotice(null);
    this.cameraFacing = status.facingMode;
    this.callbacks.onCameraFacingChange?.(this.cameraFacing);

    // Mirror selfie ('user') camera naturally; un-mirror rear ('environment') camera
    const autoMirror = this.cameraFacing === 'user';
    if (this.renderConfig.mirror !== autoMirror) {
      this.renderConfig = { ...this.renderConfig, mirror: autoMirror };
      this.callbacks.onRenderConfigSync?.({ mirror: autoMirror });
    }

    this.sourceMode = 'webcam';
    this.stopLoops();
    this.engine.invalidatePbo();
    this.engine.invalidateRenderCache();
    this.configGeneration++;
    this.metrics.reset();
    this.syncGridToTargetAspect(status.width, status.height);
    this.postWorker({ type: 'forceKeyframe' });
    this.webcam.startLoop((nowMs) => this.processLiveFrame(nowMs, this.webcam.video));
    return true;
  }

  async flipCamera(): Promise<CameraFacing> {
    const next: CameraFacing = this.cameraFacing === 'user' ? 'environment' : 'user';
    const ok = await this.enableWebcam(next);
    if (!ok) {
      // Revert if device only has one camera
      await this.enableWebcam(this.cameraFacing);
    }
    return this.cameraFacing;
  }

  async setSourceMode(mode: SourceMode): Promise<SourceMode> {
    if (mode === 'webcam') {
      const ok = await this.enableWebcam(this.cameraFacing);
      if (ok) return 'webcam';
      mode = 'pattern';
    }

    this.stopLoops();
    this.webcam.stop();
    this.engine.invalidatePbo();
    this.engine.invalidateRenderCache();
    this.configGeneration++;
    this.metrics.reset();

    if (mode === 'replay') {
      if (this.replayFrames.length === 0 && this.recordedFrames.length > 0) {
        this.loadReplayFrames(this.recordedFrames, this.recordedDurationMs);
      }
      if (this.replayFrames.length === 0) {
        this.callbacks.onSourceNotice('No clip recorded or loaded yet.');
        this.sourceMode = 'pattern';
        this.syncPatternOrientation();
        this.syncGridToTargetAspect(this.pattern.canvas.width, this.pattern.canvas.height);
        this.postWorker({ type: 'forceKeyframe' });
        this.startPatternLoop();
        return 'pattern';
      }
      this.callbacks.onSourceNotice(null);
      this.sourceMode = 'replay';
      this.postWorker({ type: 'resetDecoder' });
      this.replayIndex = 0;
      this.replayOriginMs = performance.now();
      this.startReplayLoop();
      return 'replay';
    }

    this.sourceMode = 'pattern';
    this.syncPatternOrientation();
    this.syncGridToTargetAspect(this.pattern.canvas.width, this.pattern.canvas.height);
    this.postWorker({ type: 'forceKeyframe' });
    this.startPatternLoop();
    return 'pattern';
  }

  private stopLoops(): void {
    this.webcam.stopLoop();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private startPatternLoop(): void {
    const tick = (nowMs: number) => {
      if (this.sourceMode !== 'pattern') return;
      if (!this.paused) {
        const minInterval = 1000 / this.targetFps;
        if (nowMs - this.lastProcessedMs >= minInterval - 1.5) {
          this.syncPatternOrientation();
          const canvas = this.pattern.renderFrame((nowMs - this.streamStartMs) * 0.001);
          this.processLiveFrame(nowMs, canvas);
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private startReplayLoop(): void {
    const tick = (nowMs: number) => {
      if (this.sourceMode !== 'replay') return;
      if (!this.paused && !this.workerBusy && this.replayFrames.length > 0) {
        const elapsed = nowMs - this.replayOriginMs;
        const targetTs = this.replayTimestamps[this.replayIndex] ?? 0;

        if (this.replayIndex === 0 || elapsed >= targetTs) {
          const packet = this.replayFrames[this.replayIndex];
          const pktCopy = packet.slice().buffer;
          const spareOut = this.spareDecoded ?? undefined;
          this.spareDecoded = null;

          const transfer: Transferable[] = [pktCopy];
          if (spareOut) {
            transfer.push(spareOut.y, spareOut.cb, spareOut.cr, spareOut.changedMask);
          }

          this.workerBusy = true;
          this.postWorker(
            {
              type: 'decodeOnly',
              id: this.nextRequestId++,
              gen: this.configGeneration,
              packet: pktCopy,
              spareOut,
            },
            transfer,
          );

          this.replayIndex++;
          if (this.replayIndex >= this.replayFrames.length) {
            this.replayIndex = 0;
            this.replayOriginMs = nowMs;
            this.postWorker({ type: 'resetDecoder' });
          }
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private processLiveFrame(nowMs: number, source: HTMLVideoElement | HTMLCanvasElement): void {
    if (this.paused || this.workerBusy) return;

    const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (srcW <= 0 || srcH <= 0) return;

    const minInterval = 1000 / this.targetFps;
    if (this.sourceMode === 'webcam' && nowMs - this.lastProcessedMs < minInterval - 2) {
      return;
    }
    this.lastProcessedMs = nowMs;

    // Dynamically follow Fill (full-screen viewport) or Fit (native uncropped camera aspect)
    this.syncGridToTargetAspect(srcW, srcH);

    const cfg = this.encoderConfig;
    const mirror = this.sourceMode === 'webcam' && this.renderConfig.mirror;
    const relTimestamp = Math.max(0, Math.round(nowMs - this.streamStartMs));

    // 1. Non-blocking packed GPU FBO + double-buffered PBO readback
    const targetPlanes = this.acquireCapturePlanes(cfg.cols, cfg.rows, cfg.colorMode);
    const captured = this.engine.sampleSourceAsync(
      source,
      cfg.cols,
      cfg.rows,
      cfg.colorMode,
      mirror,
      relTimestamp,
      targetPlanes,
    );

    // Priming frame (PBO slot 0 in flight) — next tick harvests with 0ms GPU stall
    if (!captured) return;

    // 2. Transfer captured planes + spare output buffers zero-copy to Codec Web Worker
    this.capturePool = null;
    const spareOut = this.spareDecoded ?? undefined;
    this.spareDecoded = null;

    const yBuf = captured.planes.y.buffer as ArrayBuffer;
    const cbBuf = captured.planes.cb ? (captured.planes.cb.buffer as ArrayBuffer) : undefined;
    const crBuf = captured.planes.cr ? (captured.planes.cr.buffer as ArrayBuffer) : undefined;

    const transfer: Transferable[] = [yBuf];
    if (cbBuf) transfer.push(cbBuf);
    if (crBuf) transfer.push(crBuf);
    if (spareOut) {
      transfer.push(spareOut.y, spareOut.cb, spareOut.cr, spareOut.changedMask);
    }

    this.workerBusy = true;
    this.postWorker(
      {
        type: 'encodeAndDecode',
        id: this.nextRequestId++,
        gen: this.configGeneration,
        cols: captured.planes.cols,
        rows: captured.planes.rows,
        chromaCols: captured.planes.chromaCols,
        chromaRows: captured.planes.chromaRows,
        y: yBuf,
        cb: cbBuf,
        cr: crBuf,
        timestampMs: captured.timestampMs,
        captureMs: captured.captureMs,
        wantPacket: this.recording,
        spareOut,
      },
      transfer,
    );
  }

  private maybePushTelemetry(nowMs: number): void {
    if (nowMs - this.lastTelemetryPushMs >= 120) {
      this.lastTelemetryPushMs = nowMs;
      this.callbacks.onTelemetry(this.metrics.snapshot());
    }
  }

  private emitClipStatus(): void {
    this.callbacks.onClipStatus({
      recording: this.recording,
      frameCount: this.recordedFrames.length,
      totalBytes: this.recordedBytes,
      durationMs: this.recordedDurationMs,
    });
  }

  /** Set desired long-edge halftone grid density; adapts cols×rows to active Fill/Fit framing. */
  setGridLongEdge(longEdge: number): { cols: number; rows: number } {
    this.gridLongEdge = Math.max(64, Math.min(1280, Math.round(longEdge / 4) * 4));
    const desired = this.getTargetGridDimensions(this.lastSourceW, this.lastSourceH);
    this.updateEncoderConfig(desired);
    this.callbacks.onGridDimensionsChange?.(desired.cols, desired.rows);
    return desired;
  }

  updateEncoderConfig(partial: Partial<EncoderConfig>): void {
    const prev = this.encoderConfig;
    const next = this.normalizeEncoderConfig({ ...prev, ...partial });
    const structural =
      next.cols !== prev.cols ||
      next.rows !== prev.rows ||
      next.colorMode !== prev.colorMode ||
      next.bitDepth !== prev.bitDepth ||
      next.chromaBitDepth !== prev.chromaBitDepth;

    this.encoderConfig = next;
    if (partial.cols !== undefined || partial.rows !== undefined) {
      this.gridLongEdge = Math.max(next.cols, next.rows);
    }
    if (structural) {
      this.configGeneration++;
      this.capturePool = null;
      this.engine.invalidatePbo();
      this.engine.invalidateRenderCache();
    }
    this.postWorker({ type: 'updateConfig', partial: next });
  }

  updateRenderConfig(partial: Partial<RenderConfig>): void {
    const fillChanged =
      partial.fillScreen !== undefined && partial.fillScreen !== this.renderConfig.fillScreen;
    this.renderConfig = { ...this.renderConfig, ...partial };
    if (fillChanged && this.sourceMode !== 'replay') {
      this.syncPatternOrientation();
      const srcW = this.sourceMode === 'pattern' ? this.pattern.canvas.width : this.lastSourceW;
      const srcH = this.sourceMode === 'pattern' ? this.pattern.canvas.height : this.lastSourceH;
      this.syncGridToTargetAspect(srcW, srcH);
    }
    this.rerenderLastFrame(true);
  }

  setTargetFps(fps: number): void {
    this.targetFps = Math.max(5, Math.min(60, fps));
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused && this.sourceMode === 'replay') {
      const currentTs = this.replayTimestamps[this.replayIndex] ?? 0;
      this.replayOriginMs = performance.now() - currentTs;
    }
  }

  forceKeyframe(): void {
    this.postWorker({ type: 'forceKeyframe' });
  }

  rerenderLastFrame(forceRedraw = false): void {
    if (!this.lastDecoded) return;
    const mirror = this.sourceMode === 'webcam' && this.renderConfig.mirror;
    this.engine.renderDecoded(
      this.lastDecoded,
      { ...this.renderConfig, mirror },
      this.sourceMode !== 'replay',
      forceRedraw,
    );
  }

  startRecording(): void {
    this.recordedFrames = [];
    this.recordedBytes = 0;
    this.recordedDurationMs = 0;
    this.recordStartMs = performance.now();
    this.recording = true;
    this.postWorker({ type: 'forceKeyframe' });
    this.emitClipStatus();
  }

  stopRecording(): void {
    if (!this.recording) return;
    this.recording = false;
    this.loadReplayFrames(this.recordedFrames, this.recordedDurationMs);
    this.emitClipStatus();
  }

  exportClipBytes(): Uint8Array | null {
    const frames = this.recordedFrames.length > 0 ? this.recordedFrames : this.replayFrames;
    const duration =
      this.recordedFrames.length > 0 ? this.recordedDurationMs : this.replayDurationMs;
    if (frames.length === 0) return null;
    return packHtvClip(frames, duration);
  }

  exportSvgSnapshot(): string | null {
    if (!this.lastDecoded) return null;
    return exportDecodedFrameToSvg(this.lastDecoded, this.renderConfig);
  }

  async importClipBytes(bytes: Uint8Array): Promise<void> {
    const clip = unpackHtvClip(bytes);
    if (clip.frames.length === 0) {
      throw new Error('Clip contains zero frames');
    }
    this.recording = false;
    this.recordedFrames = clip.frames;
    this.recordedBytes = clip.frames.reduce((acc, f) => acc + f.byteLength, 0);
    this.recordedDurationMs = clip.durationMs;
    this.loadReplayFrames(clip.frames, clip.durationMs);
    this.emitClipStatus();
    await this.setSourceMode('replay');
  }

  private loadReplayFrames(frames: Uint8Array[], durationMs: number): void {
    this.replayFrames = frames.slice();
    this.replayDurationMs = durationMs;
    if (frames.length === 0) {
      this.replayTimestamps = [];
      return;
    }
    const baseTs = parseFrameHeader(frames[0]).timestampMs;
    this.replayTimestamps = frames.map((pkt, idx) => {
      const ts = parseFrameHeader(pkt).timestampMs;
      return ts >= baseTs ? ts - baseTs : idx * 33;
    });
  }

  destroy(): void {
    this.stopLoops();
    this.webcam.stop();
    this.worker.terminate();
    this.resizeObserver?.disconnect();
    this.engine.destroy();
  }
}
