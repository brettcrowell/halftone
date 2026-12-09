import { FrameType } from '../codec/types';

export interface PipelineTelemetry {
  fps: number;
  captureMs: number;
  encodeMs: number;
  decodeMs: number;
  renderMs: number;
  totalMs: number;
  lastFrameBytes: number;
  lastFrameType: 'I' | 'P';
  rawPackedBytes: number;
  /** Rolling average kilobytes per second (KB/s). */
  bitrateKBps: number;
  /** Rolling average compression ratio vs raw bit-packed baseline. */
  compressionRatio: number;
  /** Percentage of luma cells changed on the latest frame. */
  changedPct: number;
  /** Number of 16x16 luma tiles predicted via block motion vectors on the latest frame. */
  mvTiles: number;
  /** True when the latest frame had 0 changed cells and skipped WebGL upload/redraw. */
  idleSkipped: boolean;
  canvasWidth: number;
  canvasHeight: number;
  gridCols: number;
  gridRows: number;
  /** Last ~48 frame sizes (bytes) for lightweight sparkline visualization. */
  recentFrameBytes: number[];
}

interface Sample {
  nowMs: number;
  bytes: number;
  rawBytes: number;
  captureMs: number;
  encodeMs: number;
  decodeMs: number;
  renderMs: number;
}

export class MetricsCollector {
  private readonly samples: Sample[] = [];
  private readonly history: number[] = [];
  private readonly windowMs = 1000;
  private readonly maxSparkline = 48;

  private lastFrameBytes = 0;
  private lastFrameType: 'I' | 'P' = 'I';
  private lastRawBytes = 0;
  private lastChangedPct = 0;
  private lastMvTiles = 0;
  private lastIdleSkipped = false;
  private canvasWidth = 0;
  private canvasHeight = 0;
  private gridCols = 0;
  private gridRows = 0;

  reset(): void {
    this.samples.length = 0;
    this.history.length = 0;
    this.lastMvTiles = 0;
    this.lastIdleSkipped = false;
  }

  record(entry: {
    nowMs: number;
    bytes: number;
    rawBytes: number;
    frameType: FrameType;
    changedCells: number;
    totalCells: number;
    mvTiles: number;
    idleSkipped: boolean;
    captureMs: number;
    encodeMs: number;
    decodeMs: number;
    renderMs: number;
    canvasWidth: number;
    canvasHeight: number;
    gridCols: number;
    gridRows: number;
  }): void {
    this.lastFrameBytes = entry.bytes;
    this.lastFrameType = entry.frameType === FrameType.Keyframe ? 'I' : 'P';
    this.lastRawBytes = entry.rawBytes;
    this.lastChangedPct = entry.totalCells > 0 ? (entry.changedCells / entry.totalCells) * 100 : 0;
    this.lastMvTiles = entry.mvTiles;
    this.lastIdleSkipped = entry.idleSkipped;
    this.canvasWidth = entry.canvasWidth;
    this.canvasHeight = entry.canvasHeight;
    this.gridCols = entry.gridCols;
    this.gridRows = entry.gridRows;

    this.samples.push({
      nowMs: entry.nowMs,
      bytes: entry.bytes,
      rawBytes: entry.rawBytes,
      captureMs: entry.captureMs,
      encodeMs: entry.encodeMs,
      decodeMs: entry.decodeMs,
      renderMs: entry.renderMs,
    });

    const cutoff = entry.nowMs - this.windowMs;
    while (this.samples.length > 1 && this.samples[0].nowMs < cutoff) {
      this.samples.shift();
    }

    this.history.push(entry.bytes);
    if (this.history.length > this.maxSparkline) {
      this.history.shift();
    }
  }

  snapshot(): PipelineTelemetry {
    const n = this.samples.length;
    if (n === 0) {
      return {
        fps: 0,
        captureMs: 0,
        encodeMs: 0,
        decodeMs: 0,
        renderMs: 0,
        totalMs: 0,
        lastFrameBytes: 0,
        lastFrameType: 'I',
        rawPackedBytes: 0,
        bitrateKBps: 0,
        compressionRatio: 1,
        changedPct: 0,
        mvTiles: 0,
        idleSkipped: false,
        canvasWidth: this.canvasWidth,
        canvasHeight: this.canvasHeight,
        gridCols: this.gridCols,
        gridRows: this.gridRows,
        recentFrameBytes: [],
      };
    }

    let sumBytes = 0;
    let sumRaw = 0;
    let sumCap = 0;
    let sumEnc = 0;
    let sumDec = 0;
    let sumRen = 0;
    for (let i = 0; i < n; i++) {
      const s = this.samples[i];
      sumBytes += s.bytes;
      sumRaw += s.rawBytes;
      sumCap += s.captureMs;
      sumEnc += s.encodeMs;
      sumDec += s.decodeMs;
      sumRen += s.renderMs;
    }

    const spanSec =
      n > 1
        ? Math.max(0.1, (this.samples[n - 1].nowMs - this.samples[0].nowMs) / 1000)
        : 1 / 30;
    const fps = n > 1 ? (n - 1) / spanSec : 0;
    const bitrateKBps = sumBytes / 1024 / spanSec;
    const compressionRatio = sumBytes > 0 ? sumRaw / sumBytes : 1;

    const captureMs = sumCap / n;
    const encodeMs = sumEnc / n;
    const decodeMs = sumDec / n;
    const renderMs = sumRen / n;

    return {
      fps,
      captureMs,
      encodeMs,
      decodeMs,
      renderMs,
      totalMs: captureMs + encodeMs + decodeMs + renderMs,
      lastFrameBytes: this.lastFrameBytes,
      lastFrameType: this.lastFrameType,
      rawPackedBytes: this.lastRawBytes,
      bitrateKBps,
      compressionRatio,
      changedPct: this.lastChangedPct,
      mvTiles: this.lastMvTiles,
      idleSkipped: this.lastIdleSkipped,
      canvasWidth: this.canvasWidth,
      canvasHeight: this.canvasHeight,
      gridCols: this.gridCols,
      gridRows: this.gridRows,
      recentFrameBytes: this.history.slice(),
    };
  }
}
