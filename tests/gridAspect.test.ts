import { describe, expect, it } from 'vitest';
import { HalftoneDecoder } from '../src/codec/decoder';
import { HalftoneEncoder } from '../src/codec/encoder';
import { ColorMode, FrameType, type RawPlanes } from '../src/codec/types';
import { computeGridForAspect } from '../src/pipeline/HalftonePipeline';
import { computeCoverUvRect } from '../src/renderer/WebGLHalftoneEngine';

describe('vertical / aspect-adaptive halftone grid', () => {
  it('computes 16:9 landscape, 9:16 portrait, 3:4 portrait, iPhone 9:19.5, and 1:1 square grids with 4-aligned cols', () => {
    // 16:9 landscape (1280x720)
    expect(computeGridForAspect(240, 1280, 720)).toEqual({ cols: 240, rows: 135 });

    // 9:16 portrait (720x1280)
    const portrait916 = computeGridForAspect(240, 720, 1280);
    expect(portrait916).toEqual({ cols: 136, rows: 240 });
    expect(portrait916.cols % 4).toBe(0);

    // 9:19.5 iPhone full-screen viewport (393x852)
    const iphoneFull = computeGridForAspect(240, 393, 852);
    expect(iphoneFull).toEqual({ cols: 112, rows: 240 });
    expect(iphoneFull.cols % 4).toBe(0);

    // 3:4 portrait mobile camera (960x1280)
    const portrait34 = computeGridForAspect(240, 960, 1280);
    expect(portrait34).toEqual({ cols: 180, rows: 240 });
    expect(portrait34.cols % 4).toBe(0);

    // 1:1 square
    expect(computeGridForAspect(320, 720, 720)).toEqual({ cols: 320, rows: 320 });

    // Clamps and aligns across all presets
    for (const preset of [80, 160, 240, 320, 480, 640, 960, 1280]) {
      const p = computeGridForAspect(preset, 393, 852);
      expect(p.rows).toBe(preset);
      expect(p.cols % 4).toBe(0);
      expect(p.cols).toBeGreaterThanOrEqual(16);
      expect(p.cols).toBeLessThan(p.rows);
    }
  });

  it('computes centered cover-crop UV rects without stretching across camera and screen aspect ratios', () => {
    // Identical aspect ratio -> full texture
    expect(computeCoverUvRect(1280, 720, 240, 135)).toEqual([0, 0, 1, 1]);

    // 3:4 iOS camera (960x1280, 0.75) into 9:19.5 iPhone grid (112x240, 0.4667): crops X symmetrically
    const [ox, oy, sx, sy] = computeCoverUvRect(960, 1280, 112, 240);
    expect(oy).toBe(0);
    expect(sy).toBe(1);
    expect(sx).toBeCloseTo((112 / 240) / (960 / 1280), 6);
    expect(ox).toBeCloseTo(0.5 * (1 - sx), 6);
    // Cropped pixel aspect ratio matches destination grid aspect ratio
    expect((sx * 960) / (sy * 1280)).toBeCloseTo(112 / 240, 6);

    // 9:16 camera (720x1280) into 3:4 grid (180x240): crops Y symmetrically
    const [ox2, oy2, sx2, sy2] = computeCoverUvRect(720, 1280, 180, 240);
    expect(ox2).toBe(0);
    expect(sx2).toBe(1);
    expect(sy2).toBeCloseTo((720 / 1280) / (180 / 240), 6);
    expect(oy2).toBeCloseTo(0.5 * (1 - sy2), 6);
    expect((sx2 * 720) / (sy2 * 1280)).toBeCloseTo(180 / 240, 6);
  });

  it('round-trips portrait 112x240 YCbCr 4:2:0 I-frame and motion-compensated P-frame cleanly', () => {
    const { cols, rows } = computeGridForAspect(240, 393, 852);
    const chromaCols = (cols + 1) >> 1;
    const chromaRows = (rows + 1) >> 1;

    const makeFrame = (shiftX: number, shiftY: number): RawPlanes => {
      const y = new Uint8Array(cols * rows);
      const cb = new Uint8Array(chromaCols * chromaRows);
      const cr = new Uint8Array(chromaCols * chromaRows);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const v = Math.round(
            128 + Math.sin((c - shiftX) * 0.25) * 60 + Math.cos((r - shiftY) * 0.2) * 50,
          );
          y[r * cols + c] = Math.max(0, Math.min(255, v));
        }
      }
      for (let r = 0; r < chromaRows; r++) {
        for (let c = 0; c < chromaCols; c++) {
          cb[r * chromaCols + c] = Math.max(
            0,
            Math.min(255, Math.round(128 + Math.sin((c - shiftX * 0.5) * 0.3) * 55)),
          );
          cr[r * chromaCols + c] = Math.max(
            0,
            Math.min(255, Math.round(128 + Math.cos((r - shiftY * 0.5) * 0.3) * 55)),
          );
        }
      }
      return { cols, rows, chromaCols, chromaRows, y, cb, cr };
    };

    const enc = new HalftoneEncoder({
      cols,
      rows,
      colorMode: ColorMode.YCbCr420,
      bitDepth: 5,
      chromaBitDepth: 4,
      deadzone: 0,
      keyframeInterval: 60,
      temporalSmooth: false,
      motionEstimation: true,
    });
    const dec = new HalftoneDecoder();

    const pktI = enc.encode(makeFrame(0, 0), 0);
    expect(pktI.header.frameType).toBe(FrameType.Keyframe);
    const decI = dec.decode(pktI.packet);
    expect(decI.header.cols).toBe(112);
    expect(decI.header.rows).toBe(240);

    const pktP = enc.encode(makeFrame(2, -2), 33);
    expect(pktP.header.frameType).toBe(FrameType.Delta);
    expect(pktP.mvTiles).toBeGreaterThan(0);
    const decP = dec.decode(pktP.packet);
    expect(decP.header.cols).toBe(112);
    expect(decP.header.rows).toBe(240);
  });
});
