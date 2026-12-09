import { ColorMode, type DecodedFrame } from '../codec/types';
import {
  ANGLE_PRESETS,
  HalftoneMaskType,
  PaperStyle,
  type RenderConfig,
} from './types';

const DEG_TO_RAD = Math.PI / 180;
const CHROMA_ZERO = 128 / 255;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function toLinear(v: number): number {
  const c = clamp01(v);
  return c * c;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function fmt(n: number): string {
  const r = Math.round(n * 10) / 10;
  return r === 0 ? '0' : String(r);
}

function samplePlaneBilinear(
  plane: Uint8Array,
  w: number,
  h: number,
  u: number,
  v: number,
): number {
  const x = clamp01(u) * (w - 1);
  const y = clamp01(v) * (h - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const fx = x - x0;
  const fy = y - y0;

  const p00 = plane[y0 * w + x0];
  const p10 = plane[y0 * w + x1];
  const p01 = plane[y1 * w + x0];
  const p11 = plane[y1 * w + x1];

  const top = p00 + (p10 - p00) * fx;
  const bot = p01 + (p11 - p01) * fx;
  return (top + (bot - top) * fy) / 255;
}

function sampleDecodedRgb(frame: DecodedFrame, u: number, v: number): [number, number, number] {
  const { cols, rows, colorMode } = frame.header;
  const y = samplePlaneBilinear(frame.y, cols, rows, u, v);
  if (colorMode === ColorMode.Mono) {
    return [y, y, y];
  }
  const cb = samplePlaneBilinear(frame.cb, frame.chromaCols, frame.chromaRows, u, v) - CHROMA_ZERO;
  const cr = samplePlaneBilinear(frame.cr, frame.chromaCols, frame.chromaRows, u, v) - CHROMA_ZERO;
  const r = clamp01(y + 1.5748 * cr);
  const g = clamp01(y - 0.187324 * cb - 0.468124 * cr);
  const b = clamp01(y + 1.8556 * cb);
  return [r, g, b];
}

function rgbToCmykLinear(
  r: number,
  g: number,
  b: number,
  gcr: number,
): [number, number, number, number] {
  const c0 = 1 - toLinear(r);
  const m0 = 1 - toLinear(g);
  const y0 = 1 - toLinear(b);
  const kBase = Math.min(c0, m0, y0);
  const k = kBase * smoothstep(0.12, 0.86, kBase) * gcr;
  const inv = 1 / Math.max(1 - k, 0.0001);
  return [
    clamp01((c0 - k) * inv),
    clamp01((m0 - k) * inv),
    clamp01((y0 - k) * inv),
    clamp01(k),
  ];
}

function applyDotGain(tone: number, dotGainGamma: number): number {
  if (tone <= 0.001) return 0;
  if (tone >= 0.999) return 1;
  if (Math.abs(dotGainGamma - 1) < 0.001) return tone;
  return clamp01(Math.pow(tone, dotGainGamma));
}

function bayer8(x: number, y: number): number {
  const bx = x & 7;
  const by = y & 7;
  const xc = bx ^ by;
  let idx = 0;
  idx |= ((xc >> 2) & 1) << 1;
  idx |= ((by >> 2) & 1) << 0;
  idx |= ((xc >> 1) & 1) << 3;
  idx |= ((by >> 1) & 1) << 2;
  idx |= ((xc >> 0) & 1) << 5;
  idx |= ((by >> 0) & 1) << 4;
  return (idx + 0.5) / 64;
}

interface PlateSpec {
  id: string;
  fill: string;
  angleDeg: number;
  phaseX: number;
  phaseY: number;
  bayerOffX: number;
  bayerOffY: number;
  sampleCoverage: (rgb: [number, number, number]) => number;
}

function appendSpotPath(
  parts: string[],
  cx: number,
  cy: number,
  cellPitch: number,
  coverage: number,
  maskType: HalftoneMaskType,
): void {
  const half = cellPitch * 0.5;

  if (maskType === HalftoneMaskType.Line) {
    const h = half * coverage;
    if (h < 0.08) return;
    const x0 = cx - half;
    const y0 = cy - h;
    parts.push(`M${fmt(x0)} ${fmt(y0)}h${fmt(cellPitch)}v${fmt(h * 2)}h${fmt(-cellPitch)}Z`);
    return;
  }

  if (maskType === HalftoneMaskType.Diamond) {
    const dNorm =
      coverage < 0.5 ? Math.sqrt(coverage * 0.5) : 1 - Math.sqrt((1 - coverage) * 0.5);
    const d = dNorm * cellPitch;
    if (d < 0.1) return;
    parts.push(
      `M${fmt(cx)} ${fmt(cy - d)}L${fmt(cx + d)} ${fmt(cy)}L${fmt(cx)} ${fmt(cy + d)}L${fmt(cx - d)} ${fmt(cy)}Z`,
    );
    return;
  }

  if (maskType === HalftoneMaskType.Elliptical) {
    const r = Math.sqrt(coverage * 1.27323954) * half;
    const rx = r * 1.18;
    const ry = r * 0.85;
    if (ry < 0.08) return;
    parts.push(
      `M${fmt(cx - rx)} ${fmt(cy)}a${fmt(rx)} ${fmt(ry)} 0 1 0 ${fmt(rx * 2)} 0a${fmt(rx)} ${fmt(ry)} 0 1 0 ${fmt(-rx * 2)} 0`,
    );
    return;
  }

  // Euclidean & Round Dot: area-calibrated circles (overlapping past t = pi/4 forms authentic corner holes)
  let rNorm: number;
  if (coverage <= 0.78539816) {
    rNorm = Math.sqrt(coverage * 1.27323954);
  } else {
    const u = (coverage - 0.78539816) / (1 - 0.78539816);
    rNorm = 1 + (Math.SQRT2 - 1) * Math.pow(u, 0.65);
  }
  const r = rNorm * half;
  if (r < 0.08) return;
  parts.push(
    `M${fmt(cx - r)} ${fmt(cy)}a${fmt(r)} ${fmt(r)} 0 1 0 ${fmt(r * 2)} 0a${fmt(r)} ${fmt(r)} 0 1 0 ${fmt(-r * 2)} 0`,
  );
}

function buildPlateSvg(
  frame: DecodedFrame,
  plate: PlateSpec,
  width: number,
  height: number,
  cellPitch: number,
  config: RenderConfig,
  dotGainGamma: number,
  blendMode: 'multiply' | 'screen' | 'normal',
): string {
  const parts: string[] = [];

  if (config.maskType === HalftoneMaskType.Bayer8x8) {
    // Sub-cell 2x2 Bayer grid keeps vector file compact while reproducing FM dither texture
    const subStep = cellPitch * 0.5;
    const subCols = Math.ceil(width / subStep);
    const subRows = Math.ceil(height / subStep);
    for (let r = 0; r < subRows; r++) {
      const py = r * subStep;
      const v = (py + subStep * 0.5) / height;
      for (let c = 0; c < subCols; c++) {
        const px = c * subStep;
        const u = (px + subStep * 0.5) / width;
        const rgb = sampleDecodedRgb(frame, u, v);
        const cov = applyDotGain(plate.sampleCoverage(rgb), dotGainGamma);
        if (cov > bayer8(c + plate.bayerOffX, r + plate.bayerOffY)) {
          parts.push(`M${fmt(px)} ${fmt(py)}h${fmt(subStep)}v${fmt(subStep)}h${fmt(-subStep)}Z`);
        }
      }
    }
    if (parts.length === 0) return '';
    const style = blendMode === 'normal' ? '' : ` style="mix-blend-mode:${blendMode}"`;
    return `  <g id="${plate.id}" fill="${plate.fill}"${style}>\n    <path d="${parts.join('')}"/>\n  </g>`;
  }

  // Rotated AM halftone screen lattice
  const angleRad = plate.angleDeg * DEG_TO_RAD;
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);

  // Transform the 4 image corners into rotated lattice space to bound iteration tightly
  const corners: Array<[number, number]> = [
    [0, 0],
    [width, 0],
    [0, height],
    [width, height],
  ];
  let minRx = Infinity;
  let maxRx = -Infinity;
  let minRy = Infinity;
  let maxRy = -Infinity;
  for (const [x, y] of corners) {
    const rx = cosA * x + sinA * y;
    const ry = -sinA * x + cosA * y;
    if (rx < minRx) minRx = rx;
    if (rx > maxRx) maxRx = rx;
    if (ry < minRy) minRy = ry;
    if (ry > maxRy) maxRy = ry;
  }

  const iMin = Math.floor(minRx / cellPitch + plate.phaseX) - 1;
  const iMax = Math.ceil(maxRx / cellPitch + plate.phaseX) + 1;
  const jMin = Math.floor(minRy / cellPitch + plate.phaseY) - 1;
  const jMax = Math.ceil(maxRy / cellPitch + plate.phaseY) + 1;
  const margin = cellPitch * 0.8;

  for (let j = jMin; j <= jMax; j++) {
    const cyRot = (j + 0.5 - plate.phaseY) * cellPitch;
    for (let i = iMin; i <= iMax; i++) {
      const cxRot = (i + 0.5 - plate.phaseX) * cellPitch;
      // Map cell center back to image pixel coordinates
      const px = cosA * cxRot - sinA * cyRot;
      const py = sinA * cxRot + cosA * cyRot;

      if (px < -margin || px > width + margin || py < -margin || py > height + margin) {
        continue;
      }

      const rgb = sampleDecodedRgb(frame, px / width, py / height);
      const cov = applyDotGain(plate.sampleCoverage(rgb), dotGainGamma);
      if (cov <= 0.012) continue;

      appendSpotPath(parts, cxRot, cyRot, cellPitch, cov, config.maskType);
    }
  }

  if (parts.length === 0) return '';
  const style = blendMode === 'normal' ? '' : ` style="mix-blend-mode:${blendMode}"`;
  const transform =
    plate.angleDeg === 0 ? '' : ` transform="rotate(${fmt(plate.angleDeg)})"`;
  return `  <g id="${plate.id}" fill="${plate.fill}"${style}${transform}>\n    <path d="${parts.join('')}"/>\n  </g>`;
}

/**
 * Render a decoded HTV2 frame into a clean, print-ready multi-plate vector SVG.
 */
export function exportDecodedFrameToSvg(
  frame: DecodedFrame,
  config: RenderConfig,
  svgWidth = 1600,
): string {
  const { cols, rows, colorMode } = frame.header;
  const width = svgWidth;
  const height = Math.round((svgWidth * rows) / cols);
  const cellPitch = width / cols;
  const dotGainGamma = Math.pow(2, -config.dotGain * 1.5);

  const baseAngles = ANGLE_PRESETS[config.anglePreset];
  const off = config.angleOffsetDeg;
  const angleC = baseAngles[0] + off;
  const angleM = baseAngles[1] + off;
  const angleY = baseAngles[2] + off;
  const angleK = baseAngles[3] + off;

  let paperFill = '#fbfbfa';
  let monoInkFill = '#141518';
  let invertMono = false;
  if (config.paperStyle === PaperStyle.Newsprint) {
    paperFill = '#f1ead9';
    monoInkFill = '#1c1b18';
  } else if (config.paperStyle === PaperStyle.Dark) {
    paperFill = '#121317';
    monoInkFill = '#f5f6fa';
    invertMono = true;
  }

  const layers: string[] = [];

  if (colorMode === ColorMode.Mono) {
    const plate: PlateSpec = {
      id: 'plate-black',
      fill: monoInkFill,
      angleDeg: angleK,
      phaseX: 0,
      phaseY: 0,
      bayerOffX: 0,
      bayerOffY: 0,
      sampleCoverage: ([y]) => {
        const lin = toLinear(y);
        return invertMono ? lin : 1 - lin;
      },
    };
    const svg = buildPlateSvg(frame, plate, width, height, cellPitch, config, dotGainGamma, 'normal');
    if (svg) layers.push(svg);
  } else if (config.paperStyle === PaperStyle.Dark) {
    // Additive RGB plates on dark stock
    const rgbPlates: PlateSpec[] = [
      {
        id: 'plate-red',
        fill: '#f23833',
        angleDeg: angleC,
        phaseX: 0,
        phaseY: 0,
        bayerOffX: 0,
        bayerOffY: 0,
        sampleCoverage: ([r]) => toLinear(r),
      },
      {
        id: 'plate-green',
        fill: '#2be85e',
        angleDeg: angleM,
        phaseX: 0.33,
        phaseY: 0.17,
        bayerOffX: 4,
        bayerOffY: 0,
        sampleCoverage: ([, g]) => toLinear(g),
      },
      {
        id: 'plate-blue',
        fill: '#3373ff',
        angleDeg: angleY,
        phaseX: 0.17,
        phaseY: 0.67,
        bayerOffX: 0,
        bayerOffY: 4,
        sampleCoverage: ([, , b]) => toLinear(b),
      },
    ];
    for (const plate of rgbPlates) {
      const svg = buildPlateSvg(
        frame,
        plate,
        width,
        height,
        cellPitch,
        config,
        dotGainGamma,
        'screen',
      );
      if (svg) layers.push(svg);
    }
  } else {
    // Standard 4-plate CMYK offset print separation
    const cmykPlates: PlateSpec[] = [
      {
        id: 'plate-cyan',
        fill: '#00c2f0',
        angleDeg: angleC,
        phaseX: 0,
        phaseY: 0,
        bayerOffX: 0,
        bayerOffY: 0,
        sampleCoverage: ([r, g, b]) => rgbToCmykLinear(r, g, b, config.gcr)[0],
      },
      {
        id: 'plate-magenta',
        fill: '#f01c88',
        angleDeg: angleM,
        phaseX: 0.33,
        phaseY: 0.17,
        bayerOffX: 4,
        bayerOffY: 0,
        sampleCoverage: ([r, g, b]) => rgbToCmykLinear(r, g, b, config.gcr)[1],
      },
      {
        id: 'plate-yellow',
        fill: '#ffec00',
        angleDeg: angleY,
        phaseX: 0.17,
        phaseY: 0.67,
        bayerOffX: 0,
        bayerOffY: 4,
        sampleCoverage: ([r, g, b]) => rgbToCmykLinear(r, g, b, config.gcr)[2],
      },
      {
        id: 'plate-black',
        fill: '#18181b',
        angleDeg: angleK,
        phaseX: 0.5,
        phaseY: 0.5,
        bayerOffX: 4,
        bayerOffY: 4,
        sampleCoverage: ([r, g, b]) => rgbToCmykLinear(r, g, b, config.gcr)[3],
      },
    ];
    for (const plate of cmykPlates) {
      const svg = buildPlateSvg(
        frame,
        plate,
        width,
        height,
        cellPitch,
        config,
        dotGainGamma,
        'multiply',
      );
      if (svg) layers.push(svg);
    }
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `  <defs>`,
    `    <clipPath id="halftone-frame"><rect width="${width}" height="${height}"/></clipPath>`,
    `  </defs>`,
    `  <rect id="paper" width="${width}" height="${height}" fill="${paperFill}"/>`,
    `  <g clip-path="url(#halftone-frame)" style="isolation:isolate">`,
    ...layers,
    `  </g>`,
    `</svg>`,
    '',
  ].join('\n');
}
