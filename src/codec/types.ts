export const HTV_FRAME_MAGIC_0 = 0x48; // 'H'
export const HTV_FRAME_MAGIC_1 = 0x54; // 'T'
export const HTV_FRAME_HEADER_BYTES = 16;
export const HTV_FORMAT_VERSION = 2;

export const HTV_CLIP_MAGIC = 0x31565448; // "HTV1" little-endian container magic
export const HTV_CLIP_HEADER_BYTES = 16;

export const enum ColorMode {
  Mono = 0,
  YCbCr420 = 1,
  YCbCr444 = 2,
}

export const enum FrameType {
  Keyframe = 0,
  Delta = 1,
}

export interface EncoderConfig {
  /** Halftone grid width (number of columns). */
  cols: number;
  /** Halftone grid height (number of rows). */
  rows: number;
  /** Wire color representation. */
  colorMode: ColorMode;
  /** Luma quantization bit depth (2..8, default 5). */
  bitDepth: number;
  /** Chroma quantization bit depth (2..8, default 4). */
  chromaBitDepth?: number;
  /** Temporal hysteresis deadzone in 0..255 input units (0..32). */
  deadzone: number;
  /** Insert an I-frame every N frames. */
  keyframeInterval: number;
  /** Motion-adaptive temporal IIR denoiser before quantization (default true when deadzone > 0). */
  temporalSmooth?: boolean;
  /** Enable 16x16 block integer motion estimation on P-frames (default true). */
  motionEstimation?: boolean;
}

export interface RawPlanes {
  cols: number;
  rows: number;
  chromaCols: number;
  chromaRows: number;
  /** Full-resolution luma plane (0..255), length >= cols * rows. */
  y: Uint8Array;
  /** Optional chroma blue-difference plane (0..255, neutral 128). */
  cb?: Uint8Array;
  /** Optional chroma red-difference plane (0..255, neutral 128). */
  cr?: Uint8Array;
}

export interface FrameHeader {
  version: number;
  frameType: FrameType;
  colorMode: ColorMode;
  bitDepth: number;
  chromaBitDepth: number;
  cols: number;
  rows: number;
  timestampMs: number;
  payloadBytes: number;
}

export interface EncodedFrameResult {
  /** Standalone binary HTV2 frame packet (header + payload). */
  packet: Uint8Array;
  header: FrameHeader;
  /** Uncompressed bit-packed baseline size in bytes (without header). */
  rawPackedBytes: number;
  /** Number of luma cells whose quantized state changed on this frame. */
  changedCells: number;
  /** Total changed cells across Y + Cb + Cr planes. */
  totalChangedCells: number;
  /** Total luma cells (cols * rows). */
  totalCells: number;
  /** Number of 16x16 luma tiles that used a non-zero motion vector. */
  mvTiles: number;
  encodeMs: number;
}

export interface DecodedFrame {
  header: FrameHeader;
  chromaCols: number;
  chromaRows: number;
  /** Dequantized 0..255 luma plane (cols * rows). */
  y: Uint8Array;
  /** Dequantized 0..255 Cb plane (chromaCols * chromaRows), 128 in Mono mode. */
  cb: Uint8Array;
  /** Dequantized 0..255 Cr plane (chromaCols * chromaRows), 128 in Mono mode. */
  cr: Uint8Array;
  /** 255 where luma changed on this frame, 0 where unchanged (cols * rows). */
  changedMask: Uint8Array;
  changedCells: number;
  /** Total changed cells across Y + Cb + Cr (0 means display can skip redraw). */
  totalChangedCells: number;
  decodeMs: number;
}

export function getChromaDimensions(
  cols: number,
  rows: number,
  colorMode: ColorMode,
): { chromaCols: number; chromaRows: number } {
  if (colorMode === ColorMode.YCbCr420) {
    return {
      chromaCols: (cols + 1) >> 1,
      chromaRows: (rows + 1) >> 1,
    };
  }
  if (colorMode === ColorMode.YCbCr444) {
    return { chromaCols: cols, chromaRows: rows };
  }
  return { chromaCols: 0, chromaRows: 0 };
}

export function computeRawPackedBytes(
  cols: number,
  rows: number,
  colorMode: ColorMode,
  bitDepth: number,
  chromaBitDepth: number,
): number {
  let totalBits = cols * rows * bitDepth;
  if (colorMode !== ColorMode.Mono) {
    const { chromaCols, chromaRows } = getChromaDimensions(cols, rows, colorMode);
    totalBits += 2 * chromaCols * chromaRows * chromaBitDepth;
  }
  return (totalBits + 7) >> 3;
}
