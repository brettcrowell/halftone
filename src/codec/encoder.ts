import { BitWriter, zigzagEncode } from './bitstream';
import {
  buildChromaDequantLut,
  buildChromaQuantLut,
  buildDequantLut,
  buildQuantLut,
} from './color';
import { RansEncoder } from './rans';
import {
  ColorMode,
  FrameType,
  HTV_FORMAT_VERSION,
  HTV_FRAME_HEADER_BYTES,
  HTV_FRAME_MAGIC_0,
  HTV_FRAME_MAGIC_1,
  computeRawPackedBytes,
  getChromaDimensions,
  type EncodedFrameResult,
  type EncoderConfig,
  type FrameHeader,
  type RawPlanes,
} from './types';

export const PLANE_ALL_SKIP = 0x00;
export const PLANE_RAW_PACKED = 0x01;
export const PLANE_IFRAME_MED_RANS = 0x02;
export const PLANE_PFRAME_TILED_RANS = 0x03;

export const TILE_SKIP = 0;
export const TILE_DELTA = 1;
export const TILE_MV_DELTA = 2;
export const TILE_MV_COPY = 3;

export const LUMA_TILE_SIZE = 16;
export const MV_RADIUS = 4;
export const RANS_ESC_SYM = 31;

// Stage-1 coarse ring (+/-1 cardinal, +/-2 8-ring, +/-4 cardinal) within [-4..+4]
const COARSE_SEARCH: ReadonlyArray<[number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-2, 0],
  [2, 0],
  [0, -2],
  [0, 2],
  [-2, -2],
  [2, -2],
  [-2, 2],
  [2, 2],
  [-4, 0],
  [4, 0],
  [0, -4],
  [0, 4],
];

// Stage-2 8-neighbor fine refinement around the best coarse candidate
const FINE_SEARCH: ReadonlyArray<[number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

/** JPEG-LS Median Edge Detector (MED) spatial predictor. */
export function medPredict(
  recon: Uint8Array,
  r: number,
  c: number,
  width: number,
  midpoint: number,
  maxLevel: number,
): number {
  if (r === 0 && c === 0) return midpoint;
  const idx = r * width + c;
  if (r === 0) return recon[idx - 1];
  if (c === 0) return recon[idx - width];
  const a = recon[idx - 1];
  const b = recon[idx - width];
  const d = recon[idx - width - 1];
  let pred: number;
  if (d >= a && d >= b) {
    pred = a < b ? a : b;
  } else if (d <= a && d <= b) {
    pred = a > b ? a : b;
  } else {
    pred = a + b - d;
  }
  return pred < 0 ? 0 : pred > maxLevel ? maxLevel : pred;
}

function writeVarint(writer: BitWriter, value: number): void {
  let v = value >>> 0;
  while (v >= 0x80) {
    writer.writeByteAligned((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  writer.writeByteAligned(v);
}

/**
 * Pure TypeScript HTV2 binary halftone video encoder.
 * Combines temporal IIR pre-filtering, MED keyframe prediction, 16x16 tile skip-masks,
 * +/-4 diamond block motion compensation with shared chroma MVs, and 32-bit rANS coding.
 * Zero DOM dependencies — runs in main thread or a Web Worker.
 */
export class HalftoneEncoder {
  private config: Required<EncoderConfig>;
  private quantLutY!: Uint8Array;
  private dequantLutY!: Uint8Array;
  private quantLutC!: Uint8Array;
  private dequantLutC!: Uint8Array;

  /** Double-buffered reconstructed quantized planes (prevRecon vs currRecon). */
  private reconY = new Uint8Array(0);
  private prevReconY = new Uint8Array(0);
  private reconCb = new Uint8Array(0);
  private prevReconCb = new Uint8Array(0);
  private reconCr = new Uint8Array(0);
  private prevReconCr = new Uint8Array(0);

  /** Temporal IIR noise-filter state (raw 0..255 domain). */
  private filtY = new Uint8Array(0);
  private filtCb = new Uint8Array(0);
  private filtCr = new Uint8Array(0);
  private hasFiltState = false;

  /** Reusable scratch buffers for zero-GC encoding. */
  private symScratch = new Uint8Array(0);
  private tileModes = new Uint8Array(0);
  private lumaTileModes = new Uint8Array(0);
  private lumaMvDx = new Int8Array(0);
  private lumaMvDy = new Int8Array(0);
  private tileQuantScratch = new Uint8Array(LUMA_TILE_SIZE * LUMA_TILE_SIZE);

  private frameCounter = 0;
  private forceNextKeyframe = true;
  private readonly packetWriter = new BitWriter(65536);
  private readonly planeScratchWriter = new BitWriter(65536);
  private readonly escapeWriter = new BitWriter(4096);
  private readonly ransEncoder = new RansEncoder();

  constructor(config: EncoderConfig) {
    this.config = this.normalizeConfig(config);
    this.rebuildState();
  }

  private normalizeConfig(config: EncoderConfig): Required<EncoderConfig> {
    const bitDepth = Math.max(2, Math.min(8, config.bitDepth | 0));
    const defaultChromaBits = Math.max(2, bitDepth - 1);
    const chromaBitDepth = Math.max(
      2,
      Math.min(8, (config.chromaBitDepth ?? defaultChromaBits) | 0),
    );
    return {
      cols: Math.max(8, config.cols | 0),
      rows: Math.max(8, config.rows | 0),
      colorMode: config.colorMode,
      bitDepth,
      chromaBitDepth,
      deadzone: Math.max(0, Math.min(64, config.deadzone)),
      keyframeInterval: Math.max(1, config.keyframeInterval | 0),
      temporalSmooth: config.temporalSmooth ?? true,
      motionEstimation: config.motionEstimation ?? true,
    };
  }

  private rebuildState(): void {
    const { cols, rows, colorMode, bitDepth, chromaBitDepth } = this.config;
    this.quantLutY = buildQuantLut(bitDepth);
    this.dequantLutY = buildDequantLut(bitDepth);
    this.quantLutC = buildChromaQuantLut(chromaBitDepth);
    this.dequantLutC = buildChromaDequantLut(chromaBitDepth);

    const ySize = cols * rows;
    if (this.reconY.length !== ySize) {
      this.reconY = new Uint8Array(ySize);
      this.prevReconY = new Uint8Array(ySize);
      this.filtY = new Uint8Array(ySize);
    }
    if (this.symScratch.length < ySize) {
      this.symScratch = new Uint8Array(ySize);
    }

    const tilesX = Math.ceil(cols / LUMA_TILE_SIZE);
    const tilesY = Math.ceil(rows / LUMA_TILE_SIZE);
    const tileCount = tilesX * tilesY;
    if (this.tileModes.length < tileCount) {
      this.tileModes = new Uint8Array(tileCount);
      this.lumaTileModes = new Uint8Array(tileCount);
      this.lumaMvDx = new Int8Array(tileCount);
      this.lumaMvDy = new Int8Array(tileCount);
    }

    const { chromaCols, chromaRows } = getChromaDimensions(cols, rows, colorMode);
    const cSize = chromaCols * chromaRows;
    if (this.reconCb.length !== cSize) {
      this.reconCb = new Uint8Array(cSize);
      this.prevReconCb = new Uint8Array(cSize);
      this.reconCr = new Uint8Array(cSize);
      this.prevReconCr = new Uint8Array(cSize);
      this.filtCb = new Uint8Array(cSize);
      this.filtCr = new Uint8Array(cSize);
    }

    this.hasFiltState = false;
    this.frameCounter = 0;
    this.forceNextKeyframe = true;
  }

  getConfig(): Readonly<Required<EncoderConfig>> {
    return this.config;
  }

  updateConfig(partial: Partial<EncoderConfig>): void {
    const next = this.normalizeConfig({ ...this.config, ...partial });
    const structuralChange =
      next.cols !== this.config.cols ||
      next.rows !== this.config.rows ||
      next.colorMode !== this.config.colorMode ||
      next.bitDepth !== this.config.bitDepth ||
      next.chromaBitDepth !== this.config.chromaBitDepth;

    this.config = next;
    if (structuralChange) {
      this.rebuildState();
    }
  }

  requestKeyframe(): void {
    this.forceNextKeyframe = true;
  }

  /**
   * Motion-adaptive temporal IIR denoiser: smooths small webcam ISO jitter
   * below `thresh` while snapping instantaneously on real motion.
   */
  private applyTemporalFilter(
    raw: Uint8Array,
    filt: Uint8Array,
    len: number,
    thresh: number,
    reset: boolean,
  ): Uint8Array {
    if (!this.config.temporalSmooth || thresh <= 0) {
      return raw;
    }
    if (reset) {
      filt.set(raw.subarray(0, len));
      return filt;
    }
    for (let i = 0; i < len; i++) {
      const r = raw[i];
      const f = filt[i];
      const d = r - f;
      if (d <= thresh && d >= -thresh) {
        filt[i] = (r + f * 3 + 2) >> 2;
      } else {
        filt[i] = r;
      }
    }
    return filt;
  }

  encode(planes: RawPlanes, timestampMs: number, forceKeyframe = false): EncodedFrameResult {
    const t0 = performance.now();
    const { cols, rows, colorMode, bitDepth, chromaBitDepth, deadzone, keyframeInterval } =
      this.config;

    if (planes.cols !== cols || planes.rows !== rows) {
      throw new Error(
        `Encoder configured for ${cols}x${rows}, received ${planes.cols}x${planes.rows}`,
      );
    }

    const isKeyframe =
      forceKeyframe ||
      this.forceNextKeyframe ||
      this.frameCounter === 0 ||
      this.frameCounter % keyframeInterval === 0;

    const frameType = isKeyframe ? FrameType.Keyframe : FrameType.Delta;
    this.forceNextKeyframe = false;
    this.frameCounter++;

    // Swap prev/curr reconstructed buffers before writing new frame state
    if (!isKeyframe) {
      const tmpY = this.prevReconY;
      this.prevReconY = this.reconY;
      this.reconY = tmpY;
      if (colorMode !== ColorMode.Mono) {
        const tmpCb = this.prevReconCb;
        this.prevReconCb = this.reconCb;
        this.reconCb = tmpCb;
        const tmpCr = this.prevReconCr;
        this.prevReconCr = this.reconCr;
        this.reconCr = tmpCr;
      }
    }

    this.packetWriter.reset();

    const smoothThresh = deadzone > 0 ? Math.min(18, deadzone + 2) : 0;
    const inputY = this.applyTemporalFilter(
      planes.y,
      this.filtY,
      cols * rows,
      smoothThresh,
      !this.hasFiltState,
    );

    let changedCells = 0;
    let totalChangedCells = 0;
    let mvTiles = 0;

    if (isKeyframe) {
      changedCells = this.encodeIFramePlane(
        inputY,
        this.reconY,
        cols,
        rows,
        bitDepth,
        this.quantLutY,
        false,
      );
      totalChangedCells = changedCells;
    } else {
      const yRes = this.encodePFrameLuma(
        inputY,
        this.prevReconY,
        this.reconY,
        cols,
        rows,
        bitDepth,
        this.quantLutY,
        this.dequantLutY,
        deadzone,
      );
      changedCells = yRes.changed;
      totalChangedCells = yRes.changed;
      mvTiles = yRes.mvTiles;
    }

    // Encode Cb & Cr planes if Color mode is active
    if (colorMode !== ColorMode.Mono) {
      const { chromaCols, chromaRows } = getChromaDimensions(cols, rows, colorMode);
      if (!planes.cb || !planes.cr) {
        throw new Error('Color mode requires cb and cr planes');
      }
      const cLen = chromaCols * chromaRows;
      const chromaSmooth = deadzone > 0 ? Math.min(20, deadzone + 4) : 0;
      const inputCb = this.applyTemporalFilter(
        planes.cb,
        this.filtCb,
        cLen,
        chromaSmooth,
        !this.hasFiltState,
      );
      const inputCr = this.applyTemporalFilter(
        planes.cr,
        this.filtCr,
        cLen,
        chromaSmooth,
        !this.hasFiltState,
      );

      if (isKeyframe) {
        totalChangedCells += this.encodeIFramePlane(
          inputCb,
          this.reconCb,
          chromaCols,
          chromaRows,
          chromaBitDepth,
          this.quantLutC,
          true,
        );
        totalChangedCells += this.encodeIFramePlane(
          inputCr,
          this.reconCr,
          chromaCols,
          chromaRows,
          chromaBitDepth,
          this.quantLutC,
          true,
        );
      } else {
        const chromaTileSize = colorMode === ColorMode.YCbCr420 ? LUMA_TILE_SIZE >> 1 : LUMA_TILE_SIZE;
        const mvShift = colorMode === ColorMode.YCbCr420 ? 1 : 0;
        const chromaDeadzone = deadzone > 0 ? Math.min(64, deadzone + 3) : 0;

        totalChangedCells += this.encodePFrameChroma(
          inputCb,
          this.prevReconCb,
          this.reconCb,
          chromaCols,
          chromaRows,
          chromaTileSize,
          mvShift,
          chromaBitDepth,
          this.quantLutC,
          this.dequantLutC,
          chromaDeadzone,
        );
        totalChangedCells += this.encodePFrameChroma(
          inputCr,
          this.prevReconCr,
          this.reconCr,
          chromaCols,
          chromaRows,
          chromaTileSize,
          mvShift,
          chromaBitDepth,
          this.quantLutC,
          this.dequantLutC,
          chromaDeadzone,
        );
      }
    }

    this.hasFiltState = true;

    const payloadView = this.packetWriter.finishView();
    const payloadBytes = payloadView.byteLength;

    const packet = new Uint8Array(HTV_FRAME_HEADER_BYTES + payloadBytes);
    const dv = new DataView(packet.buffer, packet.byteOffset, HTV_FRAME_HEADER_BYTES);
    packet[0] = HTV_FRAME_MAGIC_0;
    packet[1] = HTV_FRAME_MAGIC_1;
    packet[2] =
      (HTV_FORMAT_VERSION & 0x0f) |
      ((frameType & 0x01) << 4) |
      ((colorMode & 0x03) << 5);
    packet[3] = (bitDepth & 0x0f) | ((chromaBitDepth & 0x0f) << 4);
    dv.setUint16(4, cols, true);
    dv.setUint16(6, rows, true);
    dv.setUint32(8, timestampMs >>> 0, true);
    dv.setUint32(12, payloadBytes >>> 0, true);
    packet.set(payloadView, HTV_FRAME_HEADER_BYTES);

    const header: FrameHeader = {
      version: HTV_FORMAT_VERSION,
      frameType,
      colorMode,
      bitDepth,
      chromaBitDepth,
      cols,
      rows,
      timestampMs: timestampMs >>> 0,
      payloadBytes,
    };

    return {
      packet,
      header,
      rawPackedBytes: computeRawPackedBytes(cols, rows, colorMode, bitDepth, chromaBitDepth),
      changedCells,
      totalChangedCells,
      totalCells: cols * rows,
      mvTiles,
      encodeMs: performance.now() - t0,
    };
  }

  /** Encode an I-frame plane using JPEG-LS MED spatial prediction + rANS coding. */
  private encodeIFramePlane(
    raw: Uint8Array,
    recon: Uint8Array,
    width: number,
    height: number,
    bitDepth: number,
    quantLut: Uint8Array,
    isChroma: boolean,
  ): number {
    const total = width * height;
    const maxLevel = (1 << bitDepth) - 1;
    const midpoint = isChroma ? 1 << (bitDepth - 1) : maxLevel >> 1;
    const syms = this.symScratch;

    this.escapeWriter.reset();
    let escCount = 0;

    for (let r = 0; r < height; r++) {
      const rowOff = r * width;
      for (let c = 0; c < width; c++) {
        const i = rowOff + c;
        const currQ = quantLut[raw[i]];
        const pred = medPredict(recon, r, c, width, midpoint, maxLevel);
        recon[i] = currQ;
        const zz = zigzagEncode(currQ - pred);
        if (zz < RANS_ESC_SYM) {
          syms[i] = zz;
        } else {
          syms[i] = RANS_ESC_SYM;
          this.escapeWriter.writeExpGolomb(zz - RANS_ESC_SYM, 2);
          escCount++;
        }
      }
    }

    const ransBytes = this.ransEncoder.encode(syms, total);
    const escView = escCount > 0 ? this.escapeWriter.finishView() : null;
    const escByteLen = escView ? escView.byteLength : 0;
    const rawPackedBytes = (total * bitDepth + 7) >> 3;

    if (ransBytes.byteLength + escByteLen + 4 < rawPackedBytes) {
      this.packetWriter.writeByteAligned(PLANE_IFRAME_MED_RANS);
      writeVarint(this.packetWriter, escByteLen);
      this.packetWriter.writeBytesAligned(ransBytes);
      if (escView && escByteLen > 0) {
        this.packetWriter.writeBytesAligned(escView);
      }
    } else {
      this.writeRawPlane(recon, total, bitDepth);
    }

    return total;
  }

  /**
   * Encode a P-frame luma plane using 16x16 tiles, skip-mask, spatial-predicted +/-4
   * diamond motion search, and rANS coding of only the active (changed) tiles.
   */
  private encodePFrameLuma(
    raw: Uint8Array,
    prevRecon: Uint8Array,
    recon: Uint8Array,
    width: number,
    height: number,
    bitDepth: number,
    quantLut: Uint8Array,
    dequantLut: Uint8Array,
    deadzone: number,
  ): { changed: number; mvTiles: number } {
    const tilesX = Math.ceil(width / LUMA_TILE_SIZE);
    const tilesY = Math.ceil(height / LUMA_TILE_SIZE);
    const tileCount = tilesX * tilesY;
    const modes = this.lumaTileModes;
    const mvDx = this.lumaMvDx;
    const mvDy = this.lumaMvDy;
    const syms = this.symScratch;
    const doMe = this.config.motionEstimation;

    this.escapeWriter.reset();
    let escCount = 0;
    let symPos = 0;
    let totalChanged = 0;
    let mvTiles = 0;
    let activeTiles = 0;

    for (let ty = 0; ty < tilesY; ty++) {
      const y0 = ty * LUMA_TILE_SIZE;
      const th = Math.min(LUMA_TILE_SIZE, height - y0);

      for (let tx = 0; tx < tilesX; tx++) {
        const x0 = tx * LUMA_TILE_SIZE;
        const tw = Math.min(LUMA_TILE_SIZE, width - x0);
        const tIdx = ty * tilesX + tx;

        // 1. Fast zero-MV hysteresis check
        let zeroChanged = 0;
        let zeroSad = 0;
        let ti = 0;
        for (let dy = 0; dy < th; dy++) {
          const rowOff = (y0 + dy) * width + x0;
          for (let dx = 0; dx < tw; dx++) {
            const idx = rowOff + dx;
            const prevQ = prevRecon[idx];
            const rawVal = raw[idx];
            let currQ = prevQ;
            if (deadzone > 0) {
              const diff = rawVal - dequantLut[prevQ];
              if (diff > deadzone || diff < -deadzone) {
                currQ = quantLut[rawVal];
              }
            } else {
              currQ = quantLut[rawVal];
            }
            this.tileQuantScratch[ti++] = currQ;
            if (currQ !== prevQ) {
              zeroChanged++;
              zeroSad += currQ > prevQ ? currQ - prevQ : prevQ - currQ;
            }
          }
        }

        if (zeroChanged === 0) {
          modes[tIdx] = TILE_SKIP;
          mvDx[tIdx] = 0;
          mvDy[tIdx] = 0;
          this.copyTile(prevRecon, recon, width, x0, y0, tw, th, 0, 0);
          continue;
        }

        activeTiles++;

        // 2. Spatial MV predictors + diamond search (+/-4 cells) if tile changed meaningfully
        let bestDx = 0;
        let bestDy = 0;
        if (
          doMe &&
          zeroChanged >= 4 &&
          x0 >= MV_RADIUS &&
          y0 >= MV_RADIUS &&
          x0 + tw + MV_RADIUS <= width &&
          y0 + th + MV_RADIUS <= height
        ) {
          // Require non-zero MV to beat zero-MV SAD by a small margin to pay for the 1-byte MV
          let bestSad = zeroSad - 6;

          // 2a. Test spatial neighbor MV predictors first (left and top tiles)
          if (tx > 0) {
            const ldx = mvDx[tIdx - 1];
            const ldy = mvDy[tIdx - 1];
            if (ldx !== 0 || ldy !== 0) {
              const sad = this.evalTileSad(prevRecon, width, x0, y0, tw, th, ldx, ldy, bestSad);
              if (sad < bestSad) {
                bestSad = sad;
                bestDx = ldx;
                bestDy = ldy;
              }
            }
          }
          if (bestSad > 0 && ty > 0) {
            const tdx = mvDx[tIdx - tilesX];
            const tdy = mvDy[tIdx - tilesX];
            if ((tdx !== 0 || tdy !== 0) && (tdx !== bestDx || tdy !== bestDy)) {
              const sad = this.evalTileSad(prevRecon, width, x0, y0, tw, th, tdx, tdy, bestSad);
              if (sad < bestSad) {
                bestSad = sad;
                bestDx = tdx;
                bestDy = tdy;
              }
            }
          }

          // 2b. Coarse ring search (skipped entirely if spatial predictor hit exact 0 SAD!)
          if (bestSad > 0) {
            for (let k = 0; k < COARSE_SEARCH.length; k++) {
              const cdx = COARSE_SEARCH[k][0];
              const cdy = COARSE_SEARCH[k][1];
              const sad = this.evalTileSad(prevRecon, width, x0, y0, tw, th, cdx, cdy, bestSad);
              if (sad < bestSad) {
                bestSad = sad;
                bestDx = cdx;
                bestDy = cdy;
                if (bestSad === 0) break;
              }
            }
          }

          // 2c. 8-neighbor fine refinement around the winning coarse candidate
          if (bestSad > 0 && (bestDx !== 0 || bestDy !== 0)) {
            const baseDx = bestDx;
            const baseDy = bestDy;
            for (let k = 0; k < FINE_SEARCH.length; k++) {
              const cdx = baseDx + FINE_SEARCH[k][0];
              const cdy = baseDy + FINE_SEARCH[k][1];
              if (
                (cdx === 0 && cdy === 0) ||
                cdx < -MV_RADIUS ||
                cdx > MV_RADIUS ||
                cdy < -MV_RADIUS ||
                cdy > MV_RADIUS
              ) {
                continue;
              }
              const sad = this.evalTileSad(prevRecon, width, x0, y0, tw, th, cdx, cdy, bestSad);
              if (sad < bestSad) {
                bestSad = sad;
                bestDx = cdx;
                bestDy = cdy;
                if (bestSad === 0) break;
              }
            }
          }
        }

        mvDx[tIdx] = bestDx;
        mvDy[tIdx] = bestDy;

        if (bestDx === 0 && bestDy === 0) {
          modes[tIdx] = TILE_DELTA;
          ti = 0;
          for (let dy = 0; dy < th; dy++) {
            const rowOff = (y0 + dy) * width + x0;
            for (let dx = 0; dx < tw; dx++) {
              const idx = rowOff + dx;
              const prevQ = prevRecon[idx];
              const currQ = this.tileQuantScratch[ti++];
              recon[idx] = currQ;
              const delta = currQ - prevQ;
              if (delta !== 0) totalChanged++;
              const zz = zigzagEncode(delta);
              if (zz < RANS_ESC_SYM) {
                syms[symPos++] = zz;
              } else {
                syms[symPos++] = RANS_ESC_SYM;
                this.escapeWriter.writeExpGolomb(zz - RANS_ESC_SYM, 2);
                escCount++;
              }
            }
          }
        } else {
          mvTiles++;
          // Check if MV prediction matches every cell within deadzone (TILE_MV_COPY = 0 residuals!)
          const symStart = symPos;
          let mvNonZeroResiduals = 0;
          for (let dy = 0; dy < th; dy++) {
            const dstRow = (y0 + dy) * width + x0;
            const srcRow = (y0 + dy + bestDy) * width + x0 + bestDx;
            for (let dx = 0; dx < tw; dx++) {
              const dstIdx = dstRow + dx;
              const predQ = prevRecon[srcRow + dx];
              const rawVal = raw[dstIdx];
              let currQ = predQ;
              if (deadzone > 0) {
                const diff = rawVal - dequantLut[predQ];
                if (diff > deadzone || diff < -deadzone) {
                  currQ = quantLut[rawVal];
                }
              } else {
                currQ = quantLut[rawVal];
              }
              recon[dstIdx] = currQ;
              if (currQ !== prevRecon[dstIdx]) totalChanged++;
              const delta = currQ - predQ;
              if (delta !== 0) mvNonZeroResiduals++;
              const zz = zigzagEncode(delta);
              if (zz < RANS_ESC_SYM) {
                syms[symPos++] = zz;
              } else {
                syms[symPos++] = RANS_ESC_SYM;
                this.escapeWriter.writeExpGolomb(zz - RANS_ESC_SYM, 2);
                escCount++;
              }
            }
          }

          if (mvNonZeroResiduals === 0) {
            // Rewind symbols: entire 16x16 tile reconstructed purely by motion vector!
            modes[tIdx] = TILE_MV_COPY;
            symPos = symStart;
          } else {
            modes[tIdx] = TILE_MV_DELTA;
          }
        }
      }
    }

    if (activeTiles === 0) {
      this.packetWriter.writeByteAligned(PLANE_ALL_SKIP);
      return { changed: 0, mvTiles: 0 };
    }

    const usedTiled = this.emitTiledPFramePlane(
      recon,
      width * height,
      bitDepth,
      modes,
      tileCount,
      true,
      mvDx,
      mvDy,
      syms,
      symPos,
      escCount,
    );

    if (!usedTiled) {
      // Luma fell back to PLANE_RAW_PACKED so no MVs were transmitted on the wire;
      // clear luma MVs to stay in exact lockstep with the decoder for chroma planes.
      modes.fill(TILE_DELTA, 0, tileCount);
      mvDx.fill(0, 0, tileCount);
      mvDy.fill(0, 0, tileCount);
      mvTiles = 0;
    }

    return { changed: totalChanged, mvTiles };
  }

  /**
   * Encode a P-frame chroma plane sharing luma's motion vectors (zero extra MV bytes)
   * and using luma-gated deadzone on static luma tiles.
   */
  private encodePFrameChroma(
    raw: Uint8Array,
    prevRecon: Uint8Array,
    recon: Uint8Array,
    width: number,
    height: number,
    tileSize: number,
    mvShift: number,
    bitDepth: number,
    quantLut: Uint8Array,
    dequantLut: Uint8Array,
    deadzone: number,
  ): number {
    const tilesX = Math.ceil(width / tileSize);
    const tilesY = Math.ceil(height / tileSize);
    const tileCount = tilesX * tilesY;
    const modes = this.tileModes;
    const syms = this.symScratch;

    this.escapeWriter.reset();
    let escCount = 0;
    let symPos = 0;
    let totalChanged = 0;
    let activeTiles = 0;

    for (let ty = 0; ty < tilesY; ty++) {
      const y0 = ty * tileSize;
      const th = Math.min(tileSize, height - y0);

      for (let tx = 0; tx < tilesX; tx++) {
        const x0 = tx * tileSize;
        const tw = Math.min(tileSize, width - x0);
        const tIdx = ty * tilesX + tx;

        const lumaMode = this.lumaTileModes[tIdx];
        // Luma-gated deadzone: raise threshold slightly on static luma tiles to suppress chroma chatter
        const effDeadzone =
          lumaMode === TILE_SKIP && deadzone > 0 ? Math.min(64, deadzone + 4) : deadzone;

        // Inherit luma motion vector if valid inside chroma plane bounds
        let dxC = 0;
        let dyC = 0;
        if (lumaMode === TILE_MV_DELTA || lumaMode === TILE_MV_COPY) {
          const ldx = this.lumaMvDx[tIdx];
          const ldy = this.lumaMvDy[tIdx];
          dxC = mvShift === 1 ? (ldx >= 0 ? ldx >> 1 : -((-ldx) >> 1)) : ldx;
          dyC = mvShift === 1 ? (ldy >= 0 ? ldy >> 1 : -((-ldy) >> 1)) : ldy;
          if (x0 + dxC < 0 || y0 + dyC < 0 || x0 + tw + dxC > width || y0 + th + dyC > height) {
            dxC = 0;
            dyC = 0;
          }
        }

        if (dxC !== 0 || dyC !== 0) {
          // Motion-compensated chroma tile using inherited MV (0 MV bytes!)
          const symStart = symPos;
          let nonZeroRes = 0;
          for (let dy = 0; dy < th; dy++) {
            const dstRow = (y0 + dy) * width + x0;
            const srcRow = (y0 + dy + dyC) * width + x0 + dxC;
            for (let dx = 0; dx < tw; dx++) {
              const dstIdx = dstRow + dx;
              const predQ = prevRecon[srcRow + dx];
              const rawVal = raw[dstIdx];
              let currQ = predQ;
              if (effDeadzone > 0) {
                const diff = rawVal - dequantLut[predQ];
                if (diff > effDeadzone || diff < -effDeadzone) {
                  currQ = quantLut[rawVal];
                }
              } else {
                currQ = quantLut[rawVal];
              }
              recon[dstIdx] = currQ;
              if (currQ !== prevRecon[dstIdx]) totalChanged++;
              const delta = currQ - predQ;
              if (delta !== 0) nonZeroRes++;
              const zz = zigzagEncode(delta);
              if (zz < RANS_ESC_SYM) {
                syms[symPos++] = zz;
              } else {
                syms[symPos++] = RANS_ESC_SYM;
                this.escapeWriter.writeExpGolomb(zz - RANS_ESC_SYM, 2);
                escCount++;
              }
            }
          }
          activeTiles++;
          if (nonZeroRes === 0) {
            modes[tIdx] = TILE_MV_COPY;
            symPos = symStart;
          } else {
            modes[tIdx] = TILE_MV_DELTA;
          }
          continue;
        }

        // Zero-MV chroma check
        const symStart = symPos;
        let tileChanged = 0;
        for (let dy = 0; dy < th; dy++) {
          const rowOff = (y0 + dy) * width + x0;
          for (let dx = 0; dx < tw; dx++) {
            const idx = rowOff + dx;
            const prevQ = prevRecon[idx];
            const rawVal = raw[idx];
            let currQ = prevQ;
            if (effDeadzone > 0) {
              const diff = rawVal - dequantLut[prevQ];
              if (diff > effDeadzone || diff < -effDeadzone) {
                currQ = quantLut[rawVal];
              }
            } else {
              currQ = quantLut[rawVal];
            }
            recon[idx] = currQ;
            const delta = currQ - prevQ;
            if (delta !== 0) tileChanged++;
            const zz = zigzagEncode(delta);
            if (zz < RANS_ESC_SYM) {
              syms[symPos++] = zz;
            } else {
              syms[symPos++] = RANS_ESC_SYM;
              this.escapeWriter.writeExpGolomb(zz - RANS_ESC_SYM, 2);
              escCount++;
            }
          }
        }

        if (tileChanged === 0) {
          modes[tIdx] = TILE_SKIP;
          symPos = symStart;
        } else {
          modes[tIdx] = TILE_DELTA;
          totalChanged += tileChanged;
          activeTiles++;
        }
      }
    }

    if (activeTiles === 0) {
      this.packetWriter.writeByteAligned(PLANE_ALL_SKIP);
      return 0;
    }

    this.emitTiledPFramePlane(
      recon,
      width * height,
      bitDepth,
      modes,
      tileCount,
      false,
      this.lumaMvDx,
      this.lumaMvDy,
      syms,
      symPos,
      escCount,
    );

    return totalChanged;
  }

  private emitTiledPFramePlane(
    recon: Uint8Array,
    totalCells: number,
    bitDepth: number,
    modes: Uint8Array,
    tileCount: number,
    writeMvs: boolean,
    mvDx: Int8Array,
    mvDy: Int8Array,
    syms: Uint8Array,
    symCount: number,
    escCount: number,
  ): boolean {
    const sw = this.planeScratchWriter;
    sw.reset();

    // Pack tile modes (2 bits per tile)
    for (let i = 0; i < tileCount; i++) {
      sw.writeBits(modes[i], 2);
    }
    sw.alignToByte();

    // Write 1-byte MV per MV tile (luma only; chroma inherits luma MVs)
    if (writeMvs) {
      for (let i = 0; i < tileCount; i++) {
        if (modes[i] === TILE_MV_DELTA || modes[i] === TILE_MV_COPY) {
          const packedMv = ((mvDx[i] + MV_RADIUS) << 4) | (mvDy[i] + MV_RADIUS);
          sw.writeByteAligned(packedMv);
        }
      }
    }

    if (symCount > 0) {
      const ransBytes = this.ransEncoder.encode(syms, symCount);
      const escView = escCount > 0 ? this.escapeWriter.finishView() : null;
      const escByteLen = escView ? escView.byteLength : 0;
      writeVarint(sw, escByteLen);
      sw.writeBytesAligned(ransBytes);
      if (escView && escByteLen > 0) {
        sw.writeBytesAligned(escView);
      }
    }

    const tiledView = sw.finishView();
    const rawPackedBytes = (totalCells * bitDepth + 7) >> 3;

    if (tiledView.byteLength < rawPackedBytes) {
      this.packetWriter.writeByteAligned(PLANE_PFRAME_TILED_RANS);
      this.packetWriter.writeBytesAligned(tiledView);
      return true;
    } else {
      this.writeRawPlane(recon, totalCells, bitDepth);
      return false;
    }
  }

  private writeRawPlane(recon: Uint8Array, total: number, bitDepth: number): void {
    this.packetWriter.writeByteAligned(PLANE_RAW_PACKED);
    for (let i = 0; i < total; i++) {
      this.packetWriter.writeBits(recon[i], bitDepth);
    }
    this.packetWriter.alignToByte();
  }

  private copyTile(
    src: Uint8Array,
    dst: Uint8Array,
    width: number,
    x0: number,
    y0: number,
    tw: number,
    th: number,
    dx: number,
    dy: number,
  ): void {
    for (let r = 0; r < th; r++) {
      const srcStart = (y0 + r + dy) * width + x0 + dx;
      const dstStart = (y0 + r) * width + x0;
      dst.set(src.subarray(srcStart, srcStart + tw), dstStart);
    }
  }

  private evalTileSad(
    prevRecon: Uint8Array,
    width: number,
    x0: number,
    y0: number,
    tw: number,
    th: number,
    dx: number,
    dy: number,
    bestSad: number,
  ): number {
    let sad = 0;
    const tq = this.tileQuantScratch;
    let ti = 0;
    for (let r = 0; r < th; r++) {
      const srcRow = (y0 + r + dy) * width + x0 + dx;
      for (let c = 0; c < tw; c++) {
        const diff = tq[ti++] - prevRecon[srcRow + c];
        sad += diff >= 0 ? diff : -diff;
      }
      if (sad >= bestSad) return sad;
    }
    return sad;
  }
}
