import { describe, expect, it } from 'vitest';
import {
  buildChromaDequantLut,
  buildChromaQuantLut,
  buildDequantLut,
  buildQuantLut,
} from '../src/codec/color';
import { packHtvClip, unpackHtvClip } from '../src/codec/container';
import { HalftoneDecoder } from '../src/codec/decoder';
import { HalftoneEncoder } from '../src/codec/encoder';
import { ColorMode, FrameType, type RawPlanes } from '../src/codec/types';

function makeGradientPlanes(
  cols: number,
  rows: number,
  colorMode: ColorMode,
  shift = 0,
): RawPlanes {
  const y = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      y[r * cols + c] = Math.round(((c + shift) % cols) * (255 / Math.max(1, cols - 1)));
    }
  }
  if (colorMode === ColorMode.Mono) {
    return { cols, rows, chromaCols: 0, chromaRows: 0, y };
  }
  const chromaCols = colorMode === ColorMode.YCbCr420 ? (cols + 1) >> 1 : cols;
  const chromaRows = colorMode === ColorMode.YCbCr420 ? (rows + 1) >> 1 : rows;
  const cb = new Uint8Array(chromaCols * chromaRows);
  const cr = new Uint8Array(chromaCols * chromaRows);
  for (let r = 0; r < chromaRows; r++) {
    for (let c = 0; c < chromaCols; c++) {
      cb[r * chromaCols + c] = Math.round(64 + ((r + shift) % chromaRows) * (128 / chromaRows));
      cr[r * chromaCols + c] = Math.round(64 + ((c + shift) % chromaCols) * (128 / chromaCols));
    }
  }
  return { cols, rows, chromaCols, chromaRows, y, cb, cr };
}

function makeTexturedScene(
  cols: number,
  rows: number,
  colorMode: ColorMode,
  shiftX: number,
  shiftY: number,
): RawPlanes {
  const y = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const sx = c - shiftX;
      const sy = r - shiftY;
      // Rich high-contrast checkerboard + sinusoid texture that benefits strongly from MVs
      const wave =
        Math.sin(sx * 0.27) * 55 +
        Math.cos(sy * 0.31) * 55 +
        (((sx >> 2) ^ (sy >> 2)) & 1 ? 35 : -35);
      y[r * cols + c] = Math.max(0, Math.min(255, Math.round(128 + wave)));
    }
  }
  if (colorMode === ColorMode.Mono) {
    return { cols, rows, chromaCols: 0, chromaRows: 0, y };
  }
  const chromaCols = colorMode === ColorMode.YCbCr420 ? (cols + 1) >> 1 : cols;
  const chromaRows = colorMode === ColorMode.YCbCr420 ? (rows + 1) >> 1 : rows;
  const cb = new Uint8Array(chromaCols * chromaRows);
  const cr = new Uint8Array(chromaCols * chromaRows);
  const cShiftX = colorMode === ColorMode.YCbCr420 ? shiftX >> 1 : shiftX;
  const cShiftY = colorMode === ColorMode.YCbCr420 ? shiftY >> 1 : shiftY;
  for (let r = 0; r < chromaRows; r++) {
    for (let c = 0; c < chromaCols; c++) {
      const sx = c - cShiftX;
      const sy = r - cShiftY;
      cb[r * chromaCols + c] = Math.max(
        0,
        Math.min(255, Math.round(128 + Math.sin(sx * 0.35 + sy * 0.2) * 70)),
      );
      cr[r * chromaCols + c] = Math.max(
        0,
        Math.min(255, Math.round(128 + Math.cos(sx * 0.2 - sy * 0.35) * 70)),
      );
    }
  }
  return { cols, rows, chromaCols, chromaRows, y, cb, cr };
}

function expectQuantizedMatch(
  actual: Uint8Array,
  source: Uint8Array,
  qLut: Uint8Array,
  dqLut: Uint8Array,
): void {
  let mismatches = 0;
  for (let i = 0; i < source.length; i++) {
    if (actual[i] !== dqLut[qLut[source[i]]]) {
      mismatches++;
    }
  }
  expect(mismatches).toBe(0);
}

describe('HTV2 codec', () => {
  it('preserves exact neutral gray (Cb=Cr=128) across all chroma bit depths 2..8', () => {
    for (let bitDepth = 2; bitDepth <= 8; bitDepth++) {
      const qC = buildChromaQuantLut(bitDepth);
      const dqC = buildChromaDequantLut(bitDepth);
      expect(dqC[qC[128]]).toBe(128);
    }
  });

  it('round-trips Mono I-frames and P-frames across bit depths 2..8', () => {
    const cols = 120;
    const rows = 68;
    for (let bitDepth = 2; bitDepth <= 8; bitDepth++) {
      const enc = new HalftoneEncoder({
        cols,
        rows,
        colorMode: ColorMode.Mono,
        bitDepth,
        deadzone: 0,
        keyframeInterval: 30,
      });
      const dec = new HalftoneDecoder();
      const qLut = buildQuantLut(bitDepth);
      const dqLut = buildDequantLut(bitDepth);

      const frame0 = makeGradientPlanes(cols, rows, ColorMode.Mono, 0);
      const res0 = enc.encode(frame0, 0);
      expect(res0.header.frameType).toBe(FrameType.Keyframe);
      const dec0 = dec.decode(res0.packet);
      expectQuantizedMatch(dec0.y, frame0.y, qLut, dqLut);

      // Modify a small patch for P-frame
      const frame1: RawPlanes = { ...frame0, y: frame0.y.slice() };
      for (let r = 20; r < 30; r++) {
        for (let c = 40; c < 60; c++) {
          frame1.y[r * cols + c] = 255 - frame1.y[r * cols + c];
        }
      }
      const res1 = enc.encode(frame1, 33);
      expect(res1.header.frameType).toBe(FrameType.Delta);
      const dec1 = dec.decode(res1.packet);
      expectQuantizedMatch(dec1.y, frame1.y, qLut, dqLut);
    }
  });

  it('round-trips YCbCr 4:2:0 and 4:4:4 with odd dimensions', () => {
    const cols = 241;
    const rows = 135;
    for (const colorMode of [ColorMode.YCbCr420, ColorMode.YCbCr444]) {
      const enc = new HalftoneEncoder({
        cols,
        rows,
        colorMode,
        bitDepth: 5,
        chromaBitDepth: 4,
        deadzone: 0,
        keyframeInterval: 10,
      });
      const dec = new HalftoneDecoder();
      const qY = buildQuantLut(5);
      const dqY = buildDequantLut(5);
      const qC = buildChromaQuantLut(4);
      const dqC = buildChromaDequantLut(4);

      const p0 = makeGradientPlanes(cols, rows, colorMode, 0);
      const p1 = makeGradientPlanes(cols, rows, colorMode, 5);

      const r0 = enc.encode(p0, 0);
      const d0 = dec.decode(r0.packet);
      expectQuantizedMatch(d0.y, p0.y, qY, dqY);
      expectQuantizedMatch(d0.cb, p0.cb!, qC, dqC);
      expectQuantizedMatch(d0.cr, p0.cr!, qC, dqC);

      const r1 = enc.encode(p1, 33);
      const d1 = dec.decode(r1.packet);
      expectQuantizedMatch(d1.y, p1.y, qY, dqY);
      expectQuantizedMatch(d1.cb, p1.cb!, qC, dqC);
      expectQuantizedMatch(d1.cr, p1.cr!, qC, dqC);
    }
  });

  it('uses diamond block motion compensation (TILE_MV_COPY / TILE_MV_DELTA) on panning motion', () => {
    const cols = 240;
    const rows = 135;
    const f0 = makeTexturedScene(cols, rows, ColorMode.YCbCr420, 0, 0);
    // Pan scene by (+3, -2) cells
    const f1 = makeTexturedScene(cols, rows, ColorMode.YCbCr420, 3, -2);

    const encMe = new HalftoneEncoder({
      cols,
      rows,
      colorMode: ColorMode.YCbCr420,
      bitDepth: 5,
      chromaBitDepth: 4,
      deadzone: 0,
      keyframeInterval: 60,
      motionEstimation: true,
    });
    const encNoMe = new HalftoneEncoder({
      cols,
      rows,
      colorMode: ColorMode.YCbCr420,
      bitDepth: 5,
      chromaBitDepth: 4,
      deadzone: 0,
      keyframeInterval: 60,
      motionEstimation: false,
    });

    const decMe = new HalftoneDecoder();
    const r0Me = encMe.encode(f0, 0);
    decMe.decode(r0Me.packet);
    const r1Me = encMe.encode(f1, 33);
    const d1Me = decMe.decode(r1Me.packet);

    encNoMe.encode(f0, 0);
    const r1NoMe = encNoMe.encode(f1, 33);

    // Motion estimation should match interior tiles and crush packet size dramatically
    expect(r1Me.mvTiles).toBeGreaterThan(20);
    expect(r1Me.packet.byteLength).toBeLessThan(r1NoMe.packet.byteLength * 0.45);

    // Exact bit-for-bit quantized parity with zero deadzone
    const qY = buildQuantLut(5);
    const dqY = buildDequantLut(5);
    const qC = buildChromaQuantLut(4);
    const dqC = buildChromaDequantLut(4);
    expectQuantizedMatch(d1Me.y, f1.y, qY, dqY);
    expectQuantizedMatch(d1Me.cb, f1.cb!, qC, dqC);
    expectQuantizedMatch(d1Me.cr, f1.cr!, qC, dqC);
  });

  it('round-trips 1280x720 high-resolution grid at 5-bit Y / 4-bit C with zero-change idle skip', () => {
    const cols = 1280;
    const rows = 720;
    const enc = new HalftoneEncoder({
      cols,
      rows,
      colorMode: ColorMode.YCbCr420,
      bitDepth: 5,
      chromaBitDepth: 4,
      deadzone: 7,
      keyframeInterval: 60,
    });
    const dec = new HalftoneDecoder();

    const base = makeGradientPlanes(cols, rows, ColorMode.YCbCr420, 0);
    const r0 = enc.encode(base, 0);
    const d0 = dec.decode(r0.packet);
    expect(d0.header.cols).toBe(cols);
    expect(d0.header.rows).toBe(rows);
    expect(d0.header.bitDepth).toBe(5);
    expect(d0.header.chromaBitDepth).toBe(4);

    // Identical static 720p P-frame should collapse to 19 bytes (16B header + 3x PLANE_ALL_SKIP)
    const r1 = enc.encode(base, 33);
    const d1 = dec.decode(r1.packet);
    expect(r1.changedCells).toBe(0);
    expect(r1.totalChangedCells).toBe(0);
    expect(d1.changedCells).toBe(0);
    expect(d1.totalChangedCells).toBe(0);
    expect(r1.packet.byteLength).toBe(19);
  });

  it('suppresses sensor jitter with temporal IIR pre-filter + hysteresis deadzone', () => {
    const cols = 240;
    const rows = 135;
    const enc = new HalftoneEncoder({
      cols,
      rows,
      colorMode: ColorMode.Mono,
      bitDepth: 5,
      deadzone: 7,
      keyframeInterval: 60,
      temporalSmooth: true,
    });
    const dec = new HalftoneDecoder();

    const base = makeGradientPlanes(cols, rows, ColorMode.Mono);
    const res0 = enc.encode(base, 0);
    const dec0 = dec.decode(res0.packet);
    const snap0 = dec0.y.slice();

    // Add +/- 6 sensor noise to every single cell
    const noisy: RawPlanes = { ...base, y: snap0.slice() };
    for (let i = 0; i < noisy.y.length; i++) {
      const jitter = i % 2 === 0 ? 6 : -6;
      noisy.y[i] = Math.max(0, Math.min(255, snap0[i] + jitter));
    }

    const res1 = enc.encode(noisy, 33);
    const dec1 = dec.decode(res1.packet);

    expect(res1.changedCells).toBe(0);
    expect(res1.totalChangedCells).toBe(0);
    expect(dec1.changedCells).toBe(0);
    expect(res1.packet.byteLength).toBeLessThan(24);
    expect(dec1.y).toEqual(snap0);
  });

  it('never exceeds raw bit-packed size on adversarial random noise (I-frame & Color P-frame)', () => {
    const cols = 240;
    const rows = 135;
    const enc = new HalftoneEncoder({
      cols,
      rows,
      colorMode: ColorMode.YCbCr420,
      bitDepth: 5,
      chromaBitDepth: 4,
      deadzone: 0,
      keyframeInterval: 60,
      motionEstimation: true,
    });
    const dec = new HalftoneDecoder();
    const chromaCols = (cols + 1) >> 1;
    const chromaRows = (rows + 1) >> 1;

    let seed = 1337;
    const randPlane = (len: number) => {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        buf[i] = (seed >>> 24) & 0xff;
      }
      return buf;
    };

    const qY = buildQuantLut(5);
    const dqY = buildDequantLut(5);
    const qC = buildChromaQuantLut(4);
    const dqC = buildChromaDequantLut(4);

    // Frame 0: adversarial I-frame
    const p0: RawPlanes = {
      cols,
      rows,
      chromaCols,
      chromaRows,
      y: randPlane(cols * rows),
      cb: randPlane(chromaCols * chromaRows),
      cr: randPlane(chromaCols * chromaRows),
    };
    const r0 = enc.encode(p0, 0);
    expect(r0.packet.byteLength).toBeLessThanOrEqual(16 + 3 + r0.rawPackedBytes);
    const d0 = dec.decode(r0.packet);
    expectQuantizedMatch(d0.y, p0.y, qY, dqY);
    expectQuantizedMatch(d0.cb, p0.cb!, qC, dqC);
    expectQuantizedMatch(d0.cr, p0.cr!, qC, dqC);

    // Frame 1: completely uncorrelated random color P-frame (exercises PLANE_RAW_PACKED fallback + MV sync)
    const p1: RawPlanes = {
      cols,
      rows,
      chromaCols,
      chromaRows,
      y: randPlane(cols * rows),
      cb: randPlane(chromaCols * chromaRows),
      cr: randPlane(chromaCols * chromaRows),
    };
    const r1 = enc.encode(p1, 33);
    expect(r1.packet.byteLength).toBeLessThanOrEqual(16 + 3 + r1.rawPackedBytes);
    const d1 = dec.decode(r1.packet);
    expectQuantizedMatch(d1.y, p1.y, qY, dqY);
    expectQuantizedMatch(d1.cb, p1.cb!, qC, dqC);
    expectQuantizedMatch(d1.cr, p1.cr!, qC, dqC);
  });

  it('achieves high compression on talking-head-style motion and packs/unpacks .htv clips', () => {
    const cols = 240;
    const rows = 135;
    const enc = new HalftoneEncoder({
      cols,
      rows,
      colorMode: ColorMode.YCbCr420,
      bitDepth: 5,
      chromaBitDepth: 4,
      deadzone: 7,
      keyframeInterval: 60,
    });

    const frames: Uint8Array[] = [];
    const base = makeGradientPlanes(cols, rows, ColorMode.YCbCr420);
    let totalBytes = 0;

    for (let f = 0; f < 30; f++) {
      const cur: RawPlanes = {
        ...base,
        y: base.y.slice(),
        cb: base.cb!.slice(),
        cr: base.cr!.slice(),
      };
      const x0 = 90 + (f % 15);
      for (let r = 40; r < 90; r++) {
        for (let c = x0; c < x0 + 40; c++) {
          cur.y[r * cols + c] = 200;
        }
      }
      const res = enc.encode(cur, f * 33);
      frames.push(res.packet);
      totalBytes += res.packet.byteLength;
    }

    expect(totalBytes).toBeLessThan(60_000);

    const clipBytes = packHtvClip(frames, 1000);
    const unpacked = unpackHtvClip(clipBytes);
    expect(unpacked.frames.length).toBe(30);
    expect(unpacked.durationMs).toBe(1000);

    const dec = new HalftoneDecoder();
    for (const pkt of unpacked.frames) {
      const d = dec.decode(pkt);
      expect(d.header.cols).toBe(cols);
      expect(d.header.rows).toBe(rows);
    }
  });
});
