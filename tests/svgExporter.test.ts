import { describe, expect, it } from 'vitest';
import { HalftoneDecoder } from '../src/codec/decoder';
import { HalftoneEncoder } from '../src/codec/encoder';
import { ColorMode } from '../src/codec/types';
import { DEFAULT_RENDER_CONFIG } from '../src/pipeline/HalftonePipeline';
import { exportDecodedFrameToSvg } from '../src/renderer/svgExporter';
import { HalftoneMaskType, PaperStyle } from '../src/renderer/types';

function makeDecoded(colorMode: ColorMode) {
  const cols = 40;
  const rows = 24;
  const enc = new HalftoneEncoder({
    cols,
    rows,
    colorMode,
    bitDepth: 5,
    chromaBitDepth: 4,
    deadzone: 0,
    keyframeInterval: 60,
  });
  const dec = new HalftoneDecoder();
  const y = new Uint8Array(cols * rows);
  for (let i = 0; i < y.length; i++) y[i] = (i * 11) & 0xff;
  const chromaCols = colorMode === ColorMode.YCbCr420 ? cols >> 1 : cols;
  const chromaRows = colorMode === ColorMode.YCbCr420 ? rows >> 1 : rows;
  const cb = colorMode === ColorMode.Mono ? undefined : new Uint8Array(chromaCols * chromaRows).fill(96);
  const cr = colorMode === ColorMode.Mono ? undefined : new Uint8Array(chromaCols * chromaRows).fill(176);

  const encoded = enc.encode({ cols, rows, chromaCols, chromaRows, y, cb, cr }, 0);
  return dec.decode(encoded.packet);
}

describe('SVG snapshot exporter', () => {
  it('exports a clean single-plate SVG for Mono frames', () => {
    const decoded = makeDecoded(ColorMode.Mono);
    const svg = exportDecodedFrameToSvg(decoded, DEFAULT_RENDER_CONFIG, 800);
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('id="plate-black"');
    expect(svg).not.toContain('id="plate-cyan"');
    expect(svg).toContain('transform="rotate(45)"');
  });

  it('exports 4 separated CMYK multiply plates across all mask types', () => {
    const decoded = makeDecoded(ColorMode.YCbCr420);
    const masks = [
      HalftoneMaskType.Euclidean,
      HalftoneMaskType.Round,
      HalftoneMaskType.Elliptical,
      HalftoneMaskType.Diamond,
      HalftoneMaskType.Line,
      HalftoneMaskType.Bayer8x8,
    ];
    for (const maskType of masks) {
      const svg = exportDecodedFrameToSvg(
        decoded,
        { ...DEFAULT_RENDER_CONFIG, maskType },
        800,
      );
      expect(svg).toContain('id="plate-cyan"');
      expect(svg).toContain('id="plate-magenta"');
      expect(svg).toContain('id="plate-yellow"');
      expect(svg).toContain('mix-blend-mode:multiply');
    }
  });

  it('exports additive RGB screen plates on Dark paper stock', () => {
    const decoded = makeDecoded(ColorMode.YCbCr420);
    const svg = exportDecodedFrameToSvg(
      decoded,
      { ...DEFAULT_RENDER_CONFIG, paperStyle: PaperStyle.Dark },
      800,
    );
    expect(svg).toContain('id="plate-red"');
    expect(svg).toContain('id="plate-green"');
    expect(svg).toContain('id="plate-blue"');
    expect(svg).toContain('mix-blend-mode:screen');
  });
});
