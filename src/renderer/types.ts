export const enum HalftoneMaskType {
  Euclidean = 0,
  Round = 1,
  Elliptical = 2,
  Diamond = 3,
  Line = 4,
  Bayer8x8 = 5,
}

export const enum PaperStyle {
  White = 0,
  Newsprint = 1,
  Dark = 2,
}

export const enum ViewMode {
  Halftone = 0,
  SplitCompare = 1,
  DiffHeatmap = 2,
}

export type AnglePresetId = 'offset-standard' | 'offset-alt' | 'mono-45' | 'grid-0';

export interface RenderConfig {
  maskType: HalftoneMaskType;
  paperStyle: PaperStyle;
  viewMode: ViewMode;
  anglePreset: AnglePresetId;
  /** Extra global screen rotation offset in degrees (-45..45). */
  angleOffsetDeg: number;
  /** Midtone dot-gain adjustment (-0.4..0.4). */
  dotGain: number;
  /** Gray Component Replacement strength for CMYK separation (0..1). */
  gcr: number;
  /** Split compare divider position (0..1). */
  splitPos: number;
  /** Horizontal webcam mirror. */
  mirror: boolean;
  /** Cover full viewport edge-to-edge (true) vs fit native camera aspect uncropped (false). */
  fillScreen: boolean;
}

/** Industry-standard CMYK screen angles in degrees [C, M, Y, K]. */
export const ANGLE_PRESETS: Record<AnglePresetId, [number, number, number, number]> = {
  'offset-standard': [15, 75, 0, 45],
  'offset-alt': [105, 75, 90, 15],
  'mono-45': [45, 45, 45, 45],
  'grid-0': [0, 0, 0, 0],
};

export const MASK_LABELS: Record<HalftoneMaskType, string> = {
  [HalftoneMaskType.Euclidean]: 'Euclidean (PostScript)',
  [HalftoneMaskType.Round]: 'Round Dot (Area)',
  [HalftoneMaskType.Elliptical]: 'Elliptical (Chain)',
  [HalftoneMaskType.Diamond]: 'Diamond (Rhomboid)',
  [HalftoneMaskType.Line]: 'Line Screen',
  [HalftoneMaskType.Bayer8x8]: 'Bayer 8×8 (FM Dither)',
};
