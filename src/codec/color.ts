/**
 * Full-range Rec.709 RGB <-> YCbCr conversion utilities (0..255) matching
 * the WebGL2 sampler and halftone fragment shaders.
 */

export function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return (v + 0.5) | 0;
}

/** Convert RGB (0..255) to full-range Rec.709 Y (0..255). */
export function rgbToY(r: number, g: number, b: number): number {
  return clampByte(0.2126 * r + 0.7152 * g + 0.0722 * b);
}

/** Convert RGB (0..255) to full-range Rec.709 YCbCr (0..255, neutral Cb=Cr=128). */
export function rgbToYCbCr(
  r: number,
  g: number,
  b: number,
): [y: number, cb: number, cr: number] {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const cb = 128 + (b - y) * (0.5 / (1 - 0.0722));
  const cr = 128 + (r - y) * (0.5 / (1 - 0.2126));
  return [clampByte(y), clampByte(cb), clampByte(cr)];
}

/** Convert full-range Rec.709 YCbCr (0..255) back to RGB (0..255). */
export function yCbCrToRgb(
  y: number,
  cb: number,
  cr: number,
): [r: number, g: number, b: number] {
  const cbOff = cb - 128;
  const crOff = cr - 128;
  const r = y + 1.5748 * crOff;
  const g = y - 0.187324 * cbOff - 0.468124 * crOff;
  const b = y + 1.8556 * cbOff;
  return [clampByte(r), clampByte(g), clampByte(b)];
}

/** Build a lookup table mapping luma quantized levels 0..maxLevel to 0..255. */
export function buildDequantLut(bitDepth: number): Uint8Array {
  const maxLevel = (1 << bitDepth) - 1;
  const lut = new Uint8Array(maxLevel + 1);
  for (let q = 0; q <= maxLevel; q++) {
    lut[q] = Math.round((q * 255) / maxLevel);
  }
  return lut;
}

/** Build a lookup table mapping 0..255 luma byte to quantized level 0..maxLevel. */
export function buildQuantLut(bitDepth: number): Uint8Array {
  const maxLevel = (1 << bitDepth) - 1;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = Math.round((v * maxLevel) / 255);
  }
  return lut;
}

/**
 * Build a chroma dequantization LUT anchored at exact neutral gray (128).
 * Prevents magenta/green tint shifts at even bit depths (2, 4, 6) where
 * uniform 0..maxLevel quantization has no level equal to 128.
 */
export function buildChromaDequantLut(bitDepth: number): Uint8Array {
  const maxLevel = (1 << bitDepth) - 1;
  const center = 1 << (bitDepth - 1);
  const hiSteps = maxLevel - center;
  const lut = new Uint8Array(maxLevel + 1);

  for (let q = 0; q <= maxLevel; q++) {
    if (q <= center) {
      lut[q] = Math.round((q * 128) / center);
    } else {
      lut[q] = 128 + Math.round(((q - center) * 127) / hiSteps);
    }
  }
  lut[center] = 128;
  return lut;
}

/** Build a nearest-level chroma quantization LUT matching `buildChromaDequantLut`. */
export function buildChromaQuantLut(bitDepth: number): Uint8Array {
  const dequant = buildChromaDequantLut(bitDepth);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    let bestQ = 0;
    let bestErr = 256;
    for (let q = 0; q < dequant.length; q++) {
      const err = Math.abs(v - dequant[q]);
      if (err < bestErr) {
        bestErr = err;
        bestQ = q;
      }
    }
    lut[v] = bestQ;
  }
  return lut;
}

/**
 * Downsample an RGBA8 buffer (`srcWidth × srcHeight`) into full-res Y
 * and optional 4:2:0 or 4:4:4 Cb/Cr planes (useful for tests & CPU fallback).
 */
export function rgbaToYCbCrPlanes(
  rgba: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  cols: number,
  rows: number,
  subsample420: boolean,
): { y: Uint8Array; cb: Uint8Array; cr: Uint8Array; chromaCols: number; chromaRows: number } {
  const y = new Uint8Array(cols * rows);
  const fullCb = new Uint8Array(cols * rows);
  const fullCr = new Uint8Array(cols * rows);

  for (let r = 0; r < rows; r++) {
    const sy0 = Math.floor((r * srcHeight) / rows);
    const sy1 = Math.max(sy0 + 1, Math.floor(((r + 1) * srcHeight) / rows));
    for (let c = 0; c < cols; c++) {
      const sx0 = Math.floor((c * srcWidth) / cols);
      const sx1 = Math.max(sx0 + 1, Math.floor(((c + 1) * srcWidth) / cols));

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let idx = (sy * srcWidth + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          rSum += rgba[idx];
          gSum += rgba[idx + 1];
          bSum += rgba[idx + 2];
          idx += 4;
          count++;
        }
      }
      const inv = 1 / count;
      const [yv, cbv, crv] = rgbToYCbCr(rSum * inv, gSum * inv, bSum * inv);
      const outIdx = r * cols + c;
      y[outIdx] = yv;
      fullCb[outIdx] = cbv;
      fullCr[outIdx] = crv;
    }
  }

  if (!subsample420) {
    return { y, cb: fullCb, cr: fullCr, chromaCols: cols, chromaRows: rows };
  }

  const chromaCols = (cols + 1) >> 1;
  const chromaRows = (rows + 1) >> 1;
  const cb = new Uint8Array(chromaCols * chromaRows);
  const cr = new Uint8Array(chromaCols * chromaRows);

  for (let crRow = 0; crRow < chromaRows; crRow++) {
    const y0 = crRow << 1;
    const y1 = Math.min(y0 + 1, rows - 1);
    for (let crCol = 0; crCol < chromaCols; crCol++) {
      const x0 = crCol << 1;
      const x1 = Math.min(x0 + 1, cols - 1);
      const i00 = y0 * cols + x0;
      const i01 = y0 * cols + x1;
      const i10 = y1 * cols + x0;
      const i11 = y1 * cols + x1;
      const dst = crRow * chromaCols + crCol;
      cb[dst] = (fullCb[i00] + fullCb[i01] + fullCb[i10] + fullCb[i11] + 2) >> 2;
      cr[dst] = (fullCr[i00] + fullCr[i01] + fullCr[i10] + fullCr[i11] + 2) >> 2;
    }
  }

  return { y, cb, cr, chromaCols, chromaRows };
}
