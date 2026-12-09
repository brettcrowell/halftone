import { BitReader, zigzagDecode } from './bitstream';
import { buildChromaDequantLut, buildDequantLut } from './color';
import {
  LUMA_TILE_SIZE,
  MV_RADIUS,
  PLANE_ALL_SKIP,
  PLANE_IFRAME_MED_RANS,
  PLANE_PFRAME_TILED_RANS,
  PLANE_RAW_PACKED,
  RANS_ESC_SYM,
  TILE_DELTA,
  TILE_MV_COPY,
  TILE_MV_DELTA,
  TILE_SKIP,
  medPredict,
} from './encoder';
import { RansDecoder } from './rans';
import {
  ColorMode,
  FrameType,
  HTV_FORMAT_VERSION,
  HTV_FRAME_HEADER_BYTES,
  HTV_FRAME_MAGIC_0,
  HTV_FRAME_MAGIC_1,
  getChromaDimensions,
  type DecodedFrame,
  type FrameHeader,
} from './types';

export function parseFrameHeader(packet: Uint8Array, offset = 0): FrameHeader {
  if (packet.byteLength - offset < HTV_FRAME_HEADER_BYTES) {
    throw new RangeError('HTV packet too short for header');
  }
  if (packet[offset] !== HTV_FRAME_MAGIC_0 || packet[offset + 1] !== HTV_FRAME_MAGIC_1) {
    throw new Error('Invalid HTV frame magic bytes');
  }
  const versionFlags = packet[offset + 2];
  const version = versionFlags & 0x0f;
  if (version !== HTV_FORMAT_VERSION) {
    throw new Error(`Unsupported HTV frame version: ${version} (expected ${HTV_FORMAT_VERSION})`);
  }
  const frameType = ((versionFlags >>> 4) & 0x01) as FrameType;
  const colorMode = ((versionFlags >>> 5) & 0x03) as ColorMode;

  const quantMeta = packet[offset + 3];
  const bitDepth = quantMeta & 0x0f;
  const chromaBitDepth = (quantMeta >>> 4) & 0x0f;
  if (bitDepth < 2 || bitDepth > 8 || chromaBitDepth < 2 || chromaBitDepth > 8) {
    throw new Error(`Invalid HTV bit depth: Y=${bitDepth}, C=${chromaBitDepth}`);
  }

  const dv = new DataView(packet.buffer, packet.byteOffset + offset, HTV_FRAME_HEADER_BYTES);
  const cols = dv.getUint16(4, true);
  const rows = dv.getUint16(6, true);
  const timestampMs = dv.getUint32(8, true);
  const payloadBytes = dv.getUint32(12, true);

  return {
    version,
    frameType,
    colorMode,
    bitDepth,
    chromaBitDepth,
    cols,
    rows,
    timestampMs,
    payloadBytes,
  };
}

function readVarint(buf: Uint8Array, posRef: { pos: number }): number {
  let result = 0;
  let shift = 0;
  while (true) {
    const b = buf[posRef.pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return result >>> 0;
}

/**
 * Stateful HTV2 binary decoder mirroring the encoder's double-buffered quantized state,
 * MED spatial prediction, 16x16 tiled motion compensation, and 32-bit rANS decoding.
 */
export class HalftoneDecoder {
  private cols = 0;
  private rows = 0;
  private chromaCols = 0;
  private chromaRows = 0;
  private bitDepth = 0;
  private chromaBitDepth = 0;
  private hasKeyframe = false;

  private dequantLutY: Uint8Array = new Uint8Array(0);
  private dequantLutC: Uint8Array = new Uint8Array(0);

  /** Double-buffered reconstructed quantized planes. */
  private reconY = new Uint8Array(0);
  private prevReconY = new Uint8Array(0);
  private reconCb = new Uint8Array(0);
  private prevReconCb = new Uint8Array(0);
  private reconCr = new Uint8Array(0);
  private prevReconCr = new Uint8Array(0);

  /** Dequantized 0..255 output planes ready for WebGL2 R8 texture upload. */
  private outY = new Uint8Array(0);
  private outCb = new Uint8Array(0);
  private outCr = new Uint8Array(0);
  private changedMask = new Uint8Array(0);

  /** Reusable decode scratch buffers. */
  private symScratch = new Uint8Array(0);
  private tileModes = new Uint8Array(0);
  private lumaMvDx = new Int8Array(0);
  private lumaMvDy = new Int8Array(0);

  private readonly bitReader = new BitReader(new Uint8Array(0));
  private readonly escReader = new BitReader(new Uint8Array(0));
  private readonly ransDecoder = new RansDecoder();

  reset(): void {
    this.hasKeyframe = false;
  }

  private ensureState(header: FrameHeader): void {
    const { chromaCols, chromaRows } = getChromaDimensions(
      header.cols,
      header.rows,
      header.colorMode,
    );

    if (this.bitDepth !== header.bitDepth) {
      this.bitDepth = header.bitDepth;
      this.dequantLutY = buildDequantLut(header.bitDepth);
    }
    if (this.chromaBitDepth !== header.chromaBitDepth) {
      this.chromaBitDepth = header.chromaBitDepth;
      this.dequantLutC = buildChromaDequantLut(header.chromaBitDepth);
    }

    const ySize = header.cols * header.rows;
    if (this.cols !== header.cols || this.rows !== header.rows) {
      this.cols = header.cols;
      this.rows = header.rows;
      this.reconY = new Uint8Array(ySize);
      this.prevReconY = new Uint8Array(ySize);
      this.outY = new Uint8Array(ySize);
      this.changedMask = new Uint8Array(ySize);
      this.hasKeyframe = false;
    }
    if (this.symScratch.length < ySize) {
      this.symScratch = new Uint8Array(ySize);
    }

    const tileCount =
      Math.ceil(header.cols / LUMA_TILE_SIZE) * Math.ceil(header.rows / LUMA_TILE_SIZE);
    if (this.tileModes.length < tileCount) {
      this.tileModes = new Uint8Array(tileCount);
      this.lumaMvDx = new Int8Array(tileCount);
      this.lumaMvDy = new Int8Array(tileCount);
    }

    const targetCCols = Math.max(1, chromaCols);
    const targetCRows = Math.max(1, chromaRows);
    const cSize = targetCCols * targetCRows;
    if (this.chromaCols !== targetCCols || this.chromaRows !== targetCRows) {
      this.chromaCols = targetCCols;
      this.chromaRows = targetCRows;
      this.reconCb = new Uint8Array(cSize);
      this.prevReconCb = new Uint8Array(cSize);
      this.reconCr = new Uint8Array(cSize);
      this.prevReconCr = new Uint8Array(cSize);
      this.outCb = new Uint8Array(cSize);
      this.outCr = new Uint8Array(cSize);
      this.outCb.fill(128);
      this.outCr.fill(128);
      this.hasKeyframe = false;
    }
  }

  decode(packet: Uint8Array, offset = 0): DecodedFrame {
    const t0 = performance.now();
    const header = parseFrameHeader(packet, offset);

    if (packet.byteLength - offset < HTV_FRAME_HEADER_BYTES + header.payloadBytes) {
      throw new RangeError('HTV2 packet shorter than declared payloadBytes');
    }

    this.ensureState(header);
    const isKeyframe = header.frameType === FrameType.Keyframe;
    if (!isKeyframe && !this.hasKeyframe) {
      throw new Error('Cannot decode HTV2 P-frame before receiving an I-frame');
    }

    // Swap prev/curr reconstructed buffers before decoding P-frame
    if (!isKeyframe) {
      const tmpY = this.prevReconY;
      this.prevReconY = this.reconY;
      this.reconY = tmpY;
      if (header.colorMode !== ColorMode.Mono) {
        const tmpCb = this.prevReconCb;
        this.prevReconCb = this.reconCb;
        this.reconCb = tmpCb;
        const tmpCr = this.prevReconCr;
        this.prevReconCr = this.reconCr;
        this.reconCr = tmpCr;
      }
    }

    const posRef = { pos: offset + HTV_FRAME_HEADER_BYTES };
    const endOffset = offset + HTV_FRAME_HEADER_BYTES + header.payloadBytes;

    // Decode Y plane
    const changedCells = this.decodePlane(
      packet,
      posRef,
      endOffset,
      this.prevReconY,
      this.reconY,
      this.outY,
      this.changedMask,
      header.cols,
      header.rows,
      LUMA_TILE_SIZE,
      0,
      header.bitDepth,
      this.dequantLutY,
      isKeyframe,
      false,
    );
    let totalChangedCells = changedCells;

    if (header.colorMode !== ColorMode.Mono) {
      const { chromaCols, chromaRows } = getChromaDimensions(
        header.cols,
        header.rows,
        header.colorMode,
      );
      const chromaTileSize =
        header.colorMode === ColorMode.YCbCr420 ? LUMA_TILE_SIZE >> 1 : LUMA_TILE_SIZE;
      const mvShift = header.colorMode === ColorMode.YCbCr420 ? 1 : 0;

      totalChangedCells += this.decodePlane(
        packet,
        posRef,
        endOffset,
        this.prevReconCb,
        this.reconCb,
        this.outCb,
        null,
        chromaCols,
        chromaRows,
        chromaTileSize,
        mvShift,
        header.chromaBitDepth,
        this.dequantLutC,
        isKeyframe,
        true,
      );
      totalChangedCells += this.decodePlane(
        packet,
        posRef,
        endOffset,
        this.prevReconCr,
        this.reconCr,
        this.outCr,
        null,
        chromaCols,
        chromaRows,
        chromaTileSize,
        mvShift,
        header.chromaBitDepth,
        this.dequantLutC,
        isKeyframe,
        true,
      );
    } else if (isKeyframe) {
      this.outCb.fill(128);
      this.outCr.fill(128);
    }

    if (isKeyframe) {
      this.hasKeyframe = true;
    }

    return {
      header,
      chromaCols: this.chromaCols,
      chromaRows: this.chromaRows,
      y: this.outY,
      cb: this.outCb,
      cr: this.outCr,
      changedMask: this.changedMask,
      changedCells,
      totalChangedCells,
      decodeMs: performance.now() - t0,
    };
  }

  private decodePlane(
    packet: Uint8Array,
    posRef: { pos: number },
    endOffset: number,
    prevRecon: Uint8Array,
    recon: Uint8Array,
    out: Uint8Array,
    changedMask: Uint8Array | null,
    width: number,
    height: number,
    tileSize: number,
    mvShift: number,
    bitDepth: number,
    dequantLut: Uint8Array,
    isKeyframe: boolean,
    isChroma: boolean,
  ): number {
    const total = width * height;
    const planeMode = packet[posRef.pos++];

    if (planeMode === PLANE_ALL_SKIP) {
      recon.set(prevRecon.subarray(0, total));
      if (!isChroma) {
        const tilesX = Math.ceil(width / tileSize);
        const tilesY = Math.ceil(height / tileSize);
        this.lumaMvDx.fill(0, 0, tilesX * tilesY);
        this.lumaMvDy.fill(0, 0, tilesX * tilesY);
      }
      if (changedMask) changedMask.fill(0, 0, total);
      return 0;
    }

    if (planeMode === PLANE_RAW_PACKED) {
      const byteLen = (total * bitDepth + 7) >> 3;
      this.bitReader.reset(packet, posRef.pos, byteLen);
      let changed = 0;
      for (let i = 0; i < total; i++) {
        const q = this.bitReader.readBits(bitDepth);
        const didChange = isKeyframe || q !== prevRecon[i];
        recon[i] = q;
        out[i] = dequantLut[q];
        if (changedMask) changedMask[i] = didChange ? 255 : 0;
        if (didChange) changed++;
      }
      posRef.pos += byteLen;
      if (!isChroma) {
        const tilesX = Math.ceil(width / tileSize);
        const tilesY = Math.ceil(height / tileSize);
        this.lumaMvDx.fill(0, 0, tilesX * tilesY);
        this.lumaMvDy.fill(0, 0, tilesX * tilesY);
      }
      return changed;
    }

    if (planeMode === PLANE_IFRAME_MED_RANS) {
      const escByteLen = readVarint(packet, posRef);
      posRef.pos = this.ransDecoder.decode(packet, posRef.pos, total, this.symScratch);
      if (escByteLen > 0) {
        this.escReader.reset(packet, posRef.pos, escByteLen);
        posRef.pos += escByteLen;
      }

      const maxLevel = (1 << bitDepth) - 1;
      const midpoint = isChroma ? 1 << (bitDepth - 1) : maxLevel >> 1;
      const syms = this.symScratch;

      for (let r = 0; r < height; r++) {
        const rowOff = r * width;
        for (let c = 0; c < width; c++) {
          const i = rowOff + c;
          const pred = medPredict(recon, r, c, width, midpoint, maxLevel);
          const s = syms[i];
          const zz = s < RANS_ESC_SYM ? s : RANS_ESC_SYM + this.escReader.readExpGolomb(2);
          const q = pred + zigzagDecode(zz);
          recon[i] = q;
          out[i] = dequantLut[q];
          if (changedMask) changedMask[i] = 255;
        }
      }
      return total;
    }

    if (planeMode === PLANE_PFRAME_TILED_RANS) {
      const tilesX = Math.ceil(width / tileSize);
      const tilesY = Math.ceil(height / tileSize);
      const tileCount = tilesX * tilesY;
      const modeBytes = (tileCount * 2 + 7) >> 3;

      this.bitReader.reset(packet, posRef.pos, modeBytes);
      posRef.pos += modeBytes;

      const modes = this.tileModes;
      let symCount = 0;
      for (let ty = 0; ty < tilesY; ty++) {
        const th = Math.min(tileSize, height - ty * tileSize);
        for (let tx = 0; tx < tilesX; tx++) {
          const tw = Math.min(tileSize, width - tx * tileSize);
          const tIdx = ty * tilesX + tx;
          const m = this.bitReader.readBits(2);
          modes[tIdx] = m;
          if (m === TILE_DELTA || m === TILE_MV_DELTA) {
            symCount += tw * th;
          }
        }
      }

      // Read luma MVs (chroma inherits them)
      if (!isChroma) {
        for (let i = 0; i < tileCount; i++) {
          const m = modes[i];
          if (m === TILE_MV_DELTA || m === TILE_MV_COPY) {
            const packed = packet[posRef.pos++];
            this.lumaMvDx[i] = (packed >>> 4) - MV_RADIUS;
            this.lumaMvDy[i] = (packed & 0x0f) - MV_RADIUS;
          } else {
            this.lumaMvDx[i] = 0;
            this.lumaMvDy[i] = 0;
          }
        }
      }

      if (symCount > 0) {
        const escByteLen = readVarint(packet, posRef);
        posRef.pos = this.ransDecoder.decode(packet, posRef.pos, symCount, this.symScratch);
        if (escByteLen > 0) {
          this.escReader.reset(packet, posRef.pos, escByteLen);
          posRef.pos += escByteLen;
        }
      }

      const syms = this.symScratch;
      let symPos = 0;
      let changed = 0;

      for (let ty = 0; ty < tilesY; ty++) {
        const y0 = ty * tileSize;
        const th = Math.min(tileSize, height - y0);

        for (let tx = 0; tx < tilesX; tx++) {
          const x0 = tx * tileSize;
          const tw = Math.min(tileSize, width - x0);
          const tIdx = ty * tilesX + tx;
          const m = modes[tIdx];

          if (m === TILE_SKIP) {
            for (let r = 0; r < th; r++) {
              const rowStart = (y0 + r) * width + x0;
              recon.set(prevRecon.subarray(rowStart, rowStart + tw), rowStart);
              if (changedMask) changedMask.fill(0, rowStart, rowStart + tw);
            }
            continue;
          }

          if (m === TILE_DELTA) {
            for (let r = 0; r < th; r++) {
              const rowOff = (y0 + r) * width + x0;
              for (let c = 0; c < tw; c++) {
                const idx = rowOff + c;
                const s = syms[symPos++];
                const zz =
                  s < RANS_ESC_SYM ? s : RANS_ESC_SYM + this.escReader.readExpGolomb(2);
                const q = prevRecon[idx] + zigzagDecode(zz);
                recon[idx] = q;
                out[idx] = dequantLut[q];
                if (zz !== 0) {
                  changed++;
                  if (changedMask) changedMask[idx] = 255;
                } else if (changedMask) {
                  changedMask[idx] = 0;
                }
              }
            }
            continue;
          }

          // Motion-compensated tile (TILE_MV_COPY or TILE_MV_DELTA)
          const ldx = this.lumaMvDx[tIdx];
          const ldy = this.lumaMvDy[tIdx];
          const dx =
            isChroma && mvShift === 1 ? (ldx >= 0 ? ldx >> 1 : -((-ldx) >> 1)) : ldx;
          const dy =
            isChroma && mvShift === 1 ? (ldy >= 0 ? ldy >> 1 : -((-ldy) >> 1)) : ldy;

          if (m === TILE_MV_COPY) {
            for (let r = 0; r < th; r++) {
              const dstRow = (y0 + r) * width + x0;
              const srcRow = (y0 + r + dy) * width + x0 + dx;
              for (let c = 0; c < tw; c++) {
                const dstIdx = dstRow + c;
                const q = prevRecon[srcRow + c];
                recon[dstIdx] = q;
                out[dstIdx] = dequantLut[q];
                if (q !== prevRecon[dstIdx]) {
                  changed++;
                  if (changedMask) changedMask[dstIdx] = 255;
                } else if (changedMask) {
                  changedMask[dstIdx] = 0;
                }
              }
            }
          } else {
            // TILE_MV_DELTA
            for (let r = 0; r < th; r++) {
              const dstRow = (y0 + r) * width + x0;
              const srcRow = (y0 + r + dy) * width + x0 + dx;
              for (let c = 0; c < tw; c++) {
                const dstIdx = dstRow + c;
                const predQ = prevRecon[srcRow + c];
                const s = syms[symPos++];
                const zz =
                  s < RANS_ESC_SYM ? s : RANS_ESC_SYM + this.escReader.readExpGolomb(2);
                const q = predQ + zigzagDecode(zz);
                recon[dstIdx] = q;
                out[dstIdx] = dequantLut[q];
                if (q !== prevRecon[dstIdx]) {
                  changed++;
                  if (changedMask) changedMask[dstIdx] = 255;
                } else if (changedMask) {
                  changedMask[dstIdx] = 0;
                }
              }
            }
          }
        }
      }

      if (posRef.pos > endOffset) {
        throw new RangeError('HTV2 decoder overran packet payload');
      }
      return changed;
    }

    throw new Error(`Unknown HTV2 plane mode: ${planeMode}`);
  }
}
